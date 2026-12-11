// Pump.fun 6h Paper Sprint v2 — bot paper-trading deterministik.
//
// Gagasan (ditulis sendiri di sesi ini, sintesis dari pelajaran v1 + ide
// sniper/reversion dari baseline kit): koin pump.fun baru hampir semuanya
// mati menuju nol, tapi sebagian kecil mendapat tekanan beli nyata lalu
// berlari. Bot hanya membeli koin yang SUDAH membuktikan tekanan beli itu
// — harga naik dari harga lahir dengan volume beli dominan, dibeli oleh
// banyak dompet berbeda (bukan satu klaster/bundle), dan kreatornya belum
// menjual — lalu keluar disiplin lewat stop-loss, take-profit, trailing
// stop, keluar saat kreator menjual, dan keluar paksa setelah batas waktu.
//
// Harga koin = virtual_quote_reserves / virtual_token_reserves (SOL/token),
// dihitung dari event rantai yang dikirim harness. Semua keputusan hanya
// dari data batch (tanpa jam, tanpa random, tanpa network) sehingga dua
// eksekusi menghasilkan log aksi yang identik byte-per-byte.
//
// Aturan beli (sekali per koin):
//   - koin sudah punya >= MIN_TRADES trade dan masih muda (<= MAX_TRADES);
//   - volume beli kumulatif >= MIN_BUY_VOLUME dan beli mendominasi jual
//     (>= MIN_BUY_DOMINANCE x volume jual);
//   - dibeli oleh >= MIN_BUYERS dompet berbeda, dan <= MAX_BUYERS (di atas
//     itu dicurigai launch yang di-bundle banyak dompet untuk dibuang);
//   - kreator belum pernah menjual (skip bila creator sold);
//   - harga naik dalam jendela [MIN_MOMENTUM, MAX_MOMENTUM] dari harga
//     pertama (momentum terkonfirmasi, bukan parabola di puncak);
//   - momentum MASIH berjalan: harga naik >= MIN_RECENT_MOMENTUM dalam
//     RECENT_WINDOW trade terakhir;
//   - arus bersih SOL beberapa trade terakhir positif (>= MIN_NET_FLOW).
// Aturan jual (jual seluruh token yang dipegang):
//   - stop-loss: harga turun STOP_LOSS dari harga beli;
//   - take-profit: harga naik TAKE_PROFIT dari harga beli;
//   - trailing stop: begitu harga naik TRAIL_ARM dari harga beli, stop ikut
//     naik mengikuti puncak dan jual bila harga jatuh TRAIL_DROP dari puncak;
//   - kreator menjual saat posisi dipegang -> keluar segera;
//   - basi: tidak ada trade selama STALE_SLOTS -> keluar;
//   - keluar paksa: posisi dipegang lebih dari MAX_HOLD_SLOTS.
// Ukuran: STAKE per beli (dibatasi size cap 100 bps dari real reserve);
// satu beli per koin; tidak pernah short / leverage.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

// ---- parameter strategi (varian G FINAL: TP parsial awal & besar) ----
const P = {
  STAKE_LAMPORTS: LAMPORTS_PER_SOL / 12n, // ~0,083 SOL per beli
  MIN_BUY_LAMPORTS: LAMPORTS_PER_SOL / 100n, // 0,01 SOL (syarat round trip)
  MAX_SLIPPAGE_BPS: 10_000,
  MIN_TRADES: 5,
  MAX_TRADES: 100,
  MIN_BUY_VOLUME_LAMPORTS: LAMPORTS_PER_SOL * 6n, // 6 SOL volume beli kumulatif
  MIN_BUY_DOMINANCE_NUM: 3, // volume beli >= 3x volume jual
  MIN_BUY_DOMINANCE_DEN: 1,
  MIN_BUYERS: 8, // dompet pembeli berbeda minimum
  MAX_BUYERS: 25, // di atas ini dicurigai bundle
  MIN_MOMENTUM_BPS: 3_000, // +30% dari harga pertama
  MAX_MOMENTUM_BPS: 7_000, // +70%
  RECENT_WINDOW: 10, // momentum resen diukur dari 10 trade lalu
  MIN_RECENT_MOMENTUM_BPS: 3_000, // +30% dalam 10 trade terakhir
  MIN_NET_FLOW_TRADES: 5, // arus bersih diukur dari 5 trade terakhir
  MIN_NET_FLOW_LAMPORTS: 0n, // arus bersih harus >= 0
  STOP_LOSS_BPS: 600, // -6% dari harga beli
  TAKE_PROFIT_BPS: 3_000, // +30% dari harga beli (jual sisa posisi)
  TP1_BPS: 1_500, // +15%: jual sebagian posisi dulu (TP parsial)
  TP1_PART_NUM: 2, // bagian yang dijual di TP1: 2/3
  TP1_PART_DEN: 3,
  TRAIL_ARM_BPS: 1_000, // trailing aktif setelah +10% dari harga beli
  TRAIL_DROP_BPS: 600, // jual bila jatuh 6% dari puncak sejak beli
  MAX_HOLD_SLOTS: 6_000, // keluar paksa setelah ~22 menit
  STALE_SLOTS: 3_000, // keluar bila tak ada trade selama ~11 menit
};

const BPS = 10_000n;

/** Harga (SOL per token) sebagai rasio dua bigint: quote / token. */
interface Price {
  quote: bigint;
  token: bigint;
}

/** Bandingkan harga a dengan b * (bps / 10000): true bila a >= b * bps / 10000. */
function priceAtLeast(a: Price, b: Price, bps: number): boolean {
  return a.quote * b.token * BPS >= b.quote * a.token * BigInt(bps);
}

/** Bandingkan harga a dengan b * (bps / 10000): true bila a <= b * bps / 10000. */
function priceAtMost(a: Price, b: Price, bps: number): boolean {
  return a.quote * b.token * BPS <= b.quote * a.token * BigInt(bps);
}

/** Jejak satu koin sejak lahir. */
interface CoinTrack {
  firstPrice: Price;
  firstSlot: number;
  creator: string;
  trades: number;
  buyVolume: bigint;
  sellVolume: bigint;
  buyers: Set<string>;
  creatorSold: boolean;
  lastPrice: Price;
  lastTradeSlot: number;
  /** Harga RECENT_WINDOW trade terakhir (termasuk yang terbaru). */
  recentPrices: Price[];
  /** Arus bersih SOL (beli - jual) beberapa trade terakhir. */
  recentFlows: bigint[];
  /** Harga beli (SOL per token, termasuk fee) saat posisi dibuka; null bila belum pernah dibeli. */
  buyPrice: Price | null;
  buySlot: number;
  /** Puncak harga sejak posisi dibuka (untuk trailing stop). */
  peakSinceBuy: Price | null;
  /** Apakah TP parsial sudah diambil untuk posisi ini. */
  tp1Taken: boolean;
  /** Apakah koin ini sudah pernah dibeli (satu beli per koin). */
  bought: boolean;
  /** Apakah koin ini sudah selesai (CompleteEvent). */
  complete: boolean;
}

const tracks = new Map<string, CoinTrack>();

function priceOf(state: BotState, mint: string): Price | null {
  const curve = state.curves.get(mint);
  if (curve === undefined) return null;
  if (curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) return null;
  return { quote: curve.virtual_quote_reserves, token: curve.virtual_token_reserves };
}

function netFlow(track: CoinTrack): bigint {
  let sum = 0n;
  for (const f of track.recentFlows) sum += f;
  return sum;
}

await runBot({
  onBatch(state, batch) {
    const orders: (BuyInput | SellInput)[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();

    // 1. Lipat fills yang masuk: catat harga beli dari fill buy yang berhasil.
    for (const fill of batch.fills) {
      const track = tracks.get(fill.mint);
      if (track === undefined) continue;
      if (fill.side === 'buy' && fill.status === 'filled') {
        const spent = BigInt(fill.quote_lamports);
        const tokens = BigInt(fill.token_amount);
        if (tokens > 0n) {
          track.buyPrice = { quote: spent, token: tokens };
          track.peakSinceBuy = { quote: spent, token: tokens };
          track.buySlot = fill.slot;
          track.bought = true;
        }
      }
    }

    // 2. Perbarui jejak dari event batch ini (harga + volume + pembeli per koin).
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tracks.has(e.mint)) {
          const first: Price = { quote: BigInt(e.virtual_quote_reserves), token: BigInt(e.virtual_token_reserves) };
          tracks.set(e.mint, {
            firstPrice: first,
            firstSlot: e.slot,
            creator: e.creator,
            trades: 0,
            buyVolume: 0n,
            sellVolume: 0n,
            buyers: new Set<string>(),
            creatorSold: false,
            lastPrice: first,
            lastTradeSlot: e.slot,
            recentPrices: [first],
            recentFlows: [],
            buyPrice: null,
            buySlot: 0,
            peakSinceBuy: null,
            tp1Taken: false,
            bought: false,
            complete: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        const track = tracks.get(e.mint);
        if (track === undefined) continue;
        track.trades += 1;
        track.lastTradeSlot = e.slot;
        const sol = BigInt(e.sol_amount);
        if (e.is_buy) {
          track.buyVolume += sol;
          track.buyers.add(e.user);
          track.recentFlows.push(sol);
        } else {
          track.sellVolume += sol;
          track.recentFlows.push(-sol);
          if (e.user === track.creator) track.creatorSold = true;
        }
        if (track.recentFlows.length > P.MIN_NET_FLOW_TRADES) track.recentFlows.shift();
        const p = priceOf(state, e.mint);
        if (p !== null) {
          track.lastPrice = p;
          track.recentPrices.push(p);
          if (track.recentPrices.length > P.RECENT_WINDOW + 1) track.recentPrices.shift();
        }
      } else if (e.event === 'CompleteEvent') {
        const track = tracks.get(e.mint);
        if (track !== undefined) track.complete = true;
      }
    }

    // 3. Keluar dari posisi yang dipegang: stop-loss / take-profit /
    //    trailing stop / kreator jual / basi / keluar paksa.
    for (const [mint, holding] of state.positions) {
      const track = tracks.get(mint);
      const price = priceOf(state, mint);
      if (track === undefined || price === null || track.buyPrice === null) continue;
      let sellPending = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) {
          sellPending = true;
          break;
        }
      }
      if (sellPending) continue;
      const buy = track.buyPrice;
      if (track.peakSinceBuy !== null && priceAtLeast(price, track.peakSinceBuy, BPS)) {
        track.peakSinceBuy = price;
      }
      const peak = track.peakSinceBuy ?? buy;
      const armed = priceAtLeast(price, buy, 10_000 + P.TRAIL_ARM_BPS);
      const stopHit = priceAtMost(price, buy, 10_000 - P.STOP_LOSS_BPS);
      const profitHit = priceAtLeast(price, buy, 10_000 + P.TAKE_PROFIT_BPS);
      const trailHit = armed && priceAtMost(price, peak, 10_000 - P.TRAIL_DROP_BPS);
      const stale = state.slot - track.lastTradeSlot >= P.STALE_SLOTS;
      const maxed = state.slot - track.buySlot >= P.MAX_HOLD_SLOTS;
      // TP parsial: di +TP1_BPS jual separuh posisi, sisanya tetap berjalan
      // dengan stop/trailing yang sama (harga beli tidak berubah). Bila di
      // batch yang sama kondisi keluar penuh juga kena, jual sisanya saja.
      let tp1Half = 0n;
      if (!track.tp1Taken && priceAtLeast(price, buy, 10_000 + P.TP1_BPS) && !stopHit) {
        tp1Half = (holding.token_amount * BigInt(P.TP1_PART_NUM)) / BigInt(P.TP1_PART_DEN);
        if (tp1Half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tp1Half, max_slippage_bps: P.MAX_SLIPPAGE_BPS });
          track.tp1Taken = true;
        }
      }
      if (stopHit || profitHit || trailHit || track.creatorSold || stale || maxed) {
        const rest = holding.token_amount - tp1Half;
        if (rest > 0n) {
          orders.push({ side: 'sell', mint, token_amount: rest, max_slippage_bps: P.MAX_SLIPPAGE_BPS });
        }
      }
    }

    // 4. Masuk ke koin baru yang lolos filter, dalam urutan event batch.
    //    Satu beli per koin, dan hanya bila masih ada slot posisi + kas.
    for (const e of batch.events) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      const track = tracks.get(e.mint);
      if (track === undefined || track.complete || track.bought) continue;
      if (track.trades < P.MIN_TRADES || track.trades > P.MAX_TRADES) continue;
      if (track.buyVolume < P.MIN_BUY_VOLUME_LAMPORTS) continue;
      if (track.buyVolume * BigInt(P.MIN_BUY_DOMINANCE_DEN) < track.sellVolume * BigInt(P.MIN_BUY_DOMINANCE_NUM)) continue;
      if (track.buyers.size < P.MIN_BUYERS || track.buyers.size > P.MAX_BUYERS) continue;
      if (track.creatorSold) continue;
      if (netFlow(track) < P.MIN_NET_FLOW_LAMPORTS) continue;
      const price = track.lastPrice;
      if (!priceAtLeast(price, track.firstPrice, 10_000 + P.MIN_MOMENTUM_BPS)) continue;
      if (!priceAtMost(price, track.firstPrice, 10_000 + P.MAX_MOMENTUM_BPS)) continue;
      // Momentum resen: harga RECENT_WINDOW trade lalu harus sudah naik
      // >= MIN_RECENT_MOMENTUM sampai sekarang.
      if (track.recentPrices.length < P.RECENT_WINDOW + 1) continue;
      if (!priceAtLeast(price, track.recentPrices[0], 10_000 + P.MIN_RECENT_MOMENTUM_BPS)) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < P.MIN_BUY_LAMPORTS) continue;
      if (slots <= 0) continue;
      const amount = cap < P.STAKE_LAMPORTS ? cap : P.STAKE_LAMPORTS;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: P.MAX_SLIPPAGE_BPS });
      track.bought = true;
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
