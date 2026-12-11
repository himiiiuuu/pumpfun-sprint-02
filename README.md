# Pump.fun Paper Sprint v2

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/himiiiuuu/pumpfun-sprint-02/rank.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/himiiiuuu/pumpfun-sprint-02/reward.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Bot paper-trading deterministik untuk bounty [Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) di make.fun.

## Strategi

Koin pump.fun baru hampir semuanya mati menuju nol, tapi sebagian kecil
mendapat tekanan beli nyata lalu berlari. Bot hanya membeli koin yang sudah
membuktikan tekanan beli itu — harga naik 30–70% dari harga lahir dengan
volume beli kumulatif ≥ 6 SOL dan ≥ 3x volume jual, dibeli oleh ≥ 8 dompet
berbeda (bukan bundle), kreatornya belum menjual, dan momentum masih berjalan
(+30% dalam 10 trade terakhir) — lalu keluar disiplin:

- **Take-profit parsial**: di +15% jual 2/3 posisi (kunci profit lebih awal);
- **Take-profit**: sisa posisi dijual di +30%;
- **Stop-loss**: −6% dari harga beli;
- **Trailing stop**: aktif setelah +10%, jual bila jatuh 6% dari puncak;
- **Kreator menjual / basi / keluar paksa** setelah ~22 menit.

Ukuran ~0,083 SOL per beli, satu beli per koin, maks 5 posisi terbuka, tanpa
short/leverage. Semua keputusan murni dari data batch (tanpa jam, tanpa
random, tanpa network) sehingga dua eksekusi identik byte-per-byte.

## Hasil dev (grade-local, kit baru)

| Varian | Net PnL dev | Round trips | Win rate | Max DD |
|--------|-------------|-------------|----------|--------|
| A (klon v4 #77) | −0,244 SOL | 68 | 22,1% | 2,9% |
| B (ketat, keluar cepat) | −0,230 SOL | 77 | 26,0% | 3,2% |
| C (sniper dini) | −0,275 SOL | 107 | 15,0% | 3,1% |
| D (sabar, pegang lama) | −1,036 SOL | 92 | 18,5% | 11,3% |
| E (B diperketat) | −0,107 SOL | 41 | 26,8% | 1,8% |
| F (E + TP parsial 1/2 @ +20%) | −0,053 SOL | 41 | 26,8% | 1,2% |
| **G (F + TP parsial 2/3 @ +15%)** | **+0,018 SOL** | 41 | 34,1% | 0,8% |
| H (G + entry longgar) | +0,008 SOL | 53 | 34,0% | 0,9% |

Varian G dipilih: dev PnL positif pertama, win rate tertinggi, drawdown
terkecil. Stress 20 salinan dev window (grade-local --stress): G median
−0,11 SOL (p10 −0,19 / p90 +0,01; 17/20 merugi; dev di atas 18/20) vs H
median −0,12 SOL (p10 −0,24 / p90 +0,01; 17/20 merugi) — G unggul di dev
maupun stress, meski keduanya rapuh terhadap window (peringatan dev di atas
90% salinan). Pelajaran: pegang lama merugi besar (koin mati), TP parsial
awal yang mengunci profit adalah pembeda utama.

## Menjalankan

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver docker
```

Entrypoint: `main.ts` (Node 22), SDK shim di `vendor/makefun-bot.ts`.

## Lisensi

MIT — lihat [LICENSE](LICENSE).
