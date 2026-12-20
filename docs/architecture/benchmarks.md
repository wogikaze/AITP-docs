---
title: ベンチマーク手法と Arena 実測
description: perf stat・GNU time・交互実行による厳密な計測手法、Lean 4.38 Arena 全 465 テストの実測値、主要最適化による改善履歴。
---

# ベンチマーク手法と Arena 実測

性能最適化は「正しく測ること」から始まります。特にクラウド VM 上で秒単位のベンチマークを比較する場合、**ページキャッシュの温まり具合・CPU 周波数変動・コンパイラ/PGO 条件の違い** だけで平気で ±15〜50% の誤差が出ます。

本章では AITP で確立した再現性の高い計測プロトコルと、Lean 4.38.0-rc1 Arena での実測結果をまとめます。

## 計測プロトコル

AITP のベンチマークは Lean Kernel Arena の公式ハーネス（`lka.py`）と同一の計測器を用います。

| 指標 | 計測手段 | 採用理由 |
|---|---|---|
| **ユーザー空間命令数** | `perf stat -e instructions:u` | CPU 周波数や他テナントノイズに左右されない決定論的指標（Arena の主評価軸） |
| **経過時間 (Wall)** | GNU `/usr/bin/time -v` | 並列化効率・I/O 先読み・ロック競合を含む実用レイテンシ |
| **最大 RSS** | GNU `/usr/bin/time -v` (`Maximum resident set size`) | プロセス生涯の物理メモリ上限（ページフォールト・`MADV_DONTNEED` 効果を正確に反映） |

### 交互実行（Interleaved Benchmarking）

通常の `./lka.py run` は「チェッカー A で全テストを実行 → チェッカー B で全テストを実行」という順で走ります。これだと数分〜数十分離れた時間帯の VM ノイズやページキャッシュ退避の影響を受けます。

AITP では `scripts/arena-interleaved.py` を使い、**1 テストごとにページキャッシュを事前ウォームしたうえで全チェッカーを交互実行**します。

```python
# scripts/arena-interleaved.py の中核ループ
for i, test in enumerate(tests, 1):
    cells = []
    for checker in checkers:
        result = lka.run_checker_on_test(
            checker, test, build_dir, tests_dir, results_dir,
            provenance(checker, test["name"]),
        )
        cells.append(f"{checker['name']}={result.get('correctness', 'error')[:4]}:{result['wall_time']:.2f}s")
    print(f"[{i}/{len(tests)}] {test['name']}: {' '.join(cells)}", flush=True)
```

さらに GCE 上では `--performance-monitoring-unit architectural` を有効にした `c4-standard-8`（8 vCPU / 32 GB RAM / Hyperdisk）を使用し、すべての比較を同一ビルド条件（Arena Nix シェル + `scripts/arena-build.sh` PGO）に揃えています。

## 大型 9 件の実測結果（3 者交互実行）

2026-12-20、GCE `c4-standard-8`・ページキャッシュ事前ウォーム・PGO ビルドでの `aitp`（`de05f38`）・`gruszka`（`0.2.4`）・`kefir`（`d208efe`）の 3 者交互実行結果です。全件 `correct`（誤判定 0・保留 0）。

| データセット | AITP Wall | `gruszka` | `kefir` | AITP Ginst | `gruszka` | `kefir` | AITP RSS | `gruszka` | `kefir` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `init-prelude` | **0.03 s** | 0.06 s | 0.11 s | **0.12 G** | 0.19 G | 0.36 G | **9.4 MiB** | 150.5 MiB | 10.2 MiB |
| `reachability` | **0.21 s** | 1.17 s | 0.72 s | **4.85 G** | 11.12 G | 11.90 G | **76.1 MiB** | 830.1 MiB | 425.6 MiB |
| `init` | **0.97 s** | 1.27 s | 2.12 s | **19.61 G** | 28.49 G | 38.89 G | **215.4 MiB** | 454.7 MiB | 244.3 MiB |
| `std` | **1.57 s** | 2.02 s | 5.13 s | **34.43 G** | 45.98 G | 81.87 G | **252.0 MiB** | 557.4 MiB | 268.8 MiB |
| `cedar` | **1.87 s** | 2.97 s | 6.43 s | **41.83 G** | 61.56 G | 106.70 G | **272.0 MiB** | 689.0 MiB | 305.6 MiB |
| `con-leche` | **1.82 s** | 2.27 s | 6.23 s | **45.14 G** | 53.29 G | 106.06 G | **372.6 MiB** | 692.4 MiB | 489.6 MiB |
| `navier-stokes-euler` | **3.18 s** | 5.43 s | 12.35 s | **65.12 G** | 130.38 G | 216.53 G | **441.0 MiB** | 780.7 MiB | 545.5 MiB |
| `cslib` | **4.79 s** | 9.29 s | 24.74 s | **102.99 G** | 174.65 G | 353.92 G | **493.9 MiB** | 1434.9 MiB | 632.8 MiB |
| `mathlib` | **12.47 s** | 24.28 s | 59.05 s | **282.30 G** | 472.38 G | 965.07 G | **875.4 MiB** | 2785.1 MiB | 1228.4 MiB |
| **合計 / 最大** | **26.91 s** | **48.77 s** | **116.89 s** | **596.39 G** | **978.04 G** | **1881.32 G** | **875.4 MiB** | **2785.1 MiB** | **1228.4 MiB** |

- **対 `gruszka`**: 時間 **0.55×** / 命令数 **0.61×** / 最大 RSS **0.31×**
- **対 `kefir`**: 時間 **0.23×** / 命令数 **0.32×** / 最大 RSS **0.71×**

## 小規模パフォーマンステスト（`init-prelude` + `perf/*` 全 51 件）

アルゴリズム上の病理ケース（深い β 鎖、捨てられる引数、射影の遅延展開、構造体 η、大規模行列積、`grind` 環・体簡約など）を集めた `perf/*` 50 件 + `init-prelude` の合計比較です。

| Checker | 結果 | 合計時間 | 合計命令数 | 最大 RSS | 平均 RSS |
|---|---:|---:|---:|---:|---:|
| **`aitp`** | **51/51** | **2.90 s** | **19.50 G** | **134.1 MiB** | **12.2 MiB** |
| `kefir` | 51/51 | 7.03 s (2.42×) | 42.19 G (2.16×) | 591.7 MiB (4.41×) | 31.9 MiB |
| `kefir-wasm` | 51/51 | 17.34 s (5.98×) | 164.24 G (8.42×) | 955.4 MiB (7.12×) | 136.1 MiB |
| `gruszka` | 50/51 | 56.33 s *(1 TO)* | 101.51 G | 1137.8 MiB | 214.0 MiB |
| `diesis` | 51/51 | 67.93 s (23.4×) | 727.02 G (37.3×) | 3996.7 MiB (29.8×) | 615.7 MiB |
| `lean-ember` | 51/51 | 173.35 s (59.8×) | 782.78 G (40.1×) | 3463.4 MiB (25.8×) | 514.1 MiB |

## 最適化によるブレイクスルーの軌跡

どの技術がどれだけ効いたかを振り返ると、単一の「銀の弾丸」ではなく、フェーズごとの支配的ボトルネックを順に潰した積み重ねであることがわかります。

```mermaid
flowchart TD
  S1["初期段階: NbE + 共有ヒープ + 16B Node<br/>mathlib ~3.5+ GiB / 共有ヒープ競合 +14% 命令増"] --> S2["フェーズ1: 8B Packed Node + 専有2層 Heap + 遅延メタ<br/>共有競合解消・ヒープ単価半減"]
  S2 --> S3["フェーズ2: O_TMPFILE 分割 Compaction + スライディング退避<br/>nse 440 MiB / cslib 494 MiB / mathlib 1855 MiB"]
  S3 --> S4["フェーズ3: h_reduce_nat 展開順修正 + 小型39 fixture PGO<br/>con-leche 4.7GBクラッシュ → 1.77s / 504 MiB、合計 -11.7 G 命令"]
  S4 --> S5["フェーズ4: ScannedDecl 12-bit lp_len + CompactRemap + 8M閾値<br/>mathlib 1855→875 MiB・15.8→12.47s・351→282G命令"]
```

特にフェーズ 4 の教訓は象徴的です。`AITP_DIAG=basic` で 1 秒ごとの RSS を観測したことで、「`mathlib` のチェック中 RSS はすでに 962 MB しかないのに、ロード時だけ 1494 MB に跳ねている」異常を即座に発見し、Lean 4.38 の `def` にある 64 個の `levelParams` が 6-bit 上限で並列ローダをフォールバックさせていた根本原因に到達しました。**推測ではなく計測でボトルネックを特定する**ことの威力を示す好例です。

## 関連ページ

- 並列ローダのフォールバック修正詳細: [並列 NDJSON ローダと SWAR/SIMD](/ingestion/parallel-ndjson.md)
- プロファイリング基盤: [セルフホスト PGO・非 PIE 静的リンク・計測](/build/pgo-static-link.md)

## 参考文献

1. Brendan Gregg. *Systems Performance: Enterprise and the Cloud* (2nd ed.). Addison-Wesley, 2020. https://www.brendangregg.com/systems-performance-2nd-edition-book.html
2. Linux `perf_event_open(2)` & `perf-stat(1)` manual pages. https://man7.org/linux/man-pages/man1/perf-stat.1.html
3. Emery Berger et al. *Stabilizer: Statistically Sound Performance Evaluation*. ASPLOS 2013. https://dl.acm.org/doi/10.1145/2451116.2451141
4. Tomas Kalibera, Richard Jones. *Rigorous Benchmarking in Reasonable Time*. ISMM 2013. https://kar.kent.ac.uk/33611/
5. Lean Kernel Arena live benchmark site. https://arena.lean-lang.org/
