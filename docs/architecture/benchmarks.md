---
title: ベンチマーク手法と Arena 実測
description: perf stat・GNU time・交互実行による厳密な計測手法、Lean 4.38 Arena の公開結果、主要最適化による改善履歴。
---

# ベンチマーク手法と Arena 実測

性能最適化は「正しく測ること」から始まります。特にクラウド VM 上で秒単位のベンチマークを比較する場合、**ページキャッシュの温まり具合・CPU 周波数変動・コンパイラ/PGO 条件の違い** だけで平気で ±15〜50% の誤差が出ます。

本章では AITP で確立した再現性の高い計測プロトコルと、Lean 4.38.0-rc1 Arena での実測結果をまとめます。

## 計測プロトコル

AITP のベンチマークは Lean Kernel Arena の公式ハーネス（`lka.py`）と同一の計測器を用います。

| 指標 | 計測手段 | 採用理由 |
|---|---|---|
| **ユーザー空間命令数** | `perf stat -e instructions:u` | CPU 周波数や他テナントノイズに左右されない決定論的指標（Arena の順位は `mathlib` の命令数で決まる） |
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

さらに GCE 上では `--performance-monitoring-unit architectural` を有効にした `c4-standard-8`（8 vCPU / 32 GB RAM / Hyperdisk）を使用し、ビルド条件は Arena Nix シェル + `scripts/arena-build.sh` PGO に揃えています。

開発中の A/B 比較は `scripts/quick-bench.sh` で行います。手元でビルドしたバイナリだけを VM へ送り、比較相手は一度ビルドしたものを `scripts/competitors.sh` で登録して使い回します。命令数・時間・最大 RSS の 3 つは同じ 1 回の実行から取ります。

## 大型 9 件の比較（Arena の公開結果）

[Lean Kernel Arena](https://arena.lean-lang.org/) が 2026-12-23 10:15 UTC に公開した [`results.json`](https://arena.lean-lang.org/results.json) の値です。AITP は v0.1.0 と同じ `7606ef4` です。

- 各チェッカー 1 回ずつの計測なので、数 % の差は誤差の範囲です。
- スレッド数はチェッカーごとの設定に従います。`aitp`・`slean`・`diesis`・`kefir` は 8、`gruszka` は 4 と申告しています。
- 「—」は、受理に至らなかったテスト（判定保留など）です。順位は、そのテストを受理したチェッカーの中で数えています。
- `rpylean` は CPU ごとにワーカープロセスを分けるため、RSS は全体ではなく、最も大きい 1 プロセスの値です。

### 経過時間（秒）

| データセット | `aitp` | `slean` | `rpylean` | `gruszka` | `diesis` | `kefir` | `hyperlean` | 全チェッカー中の `aitp` の順位 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `init-prelude` | **0.02** | 0.12 | 0.03 | 0.06 | 0.06 | 0.11 | 0.06 | 1 / 24 |
| `reachability` | **0.16** | — | — | 0.87 | 0.87 | 0.82 | 1.77 | 1 / 20 |
| `init` | **0.37** | 0.77 | 0.67 | 0.92 | 1.77 | 1.62 | 3.77 | 1 / 24 |
| `std` | **0.67** | 1.27 | 1.27 | 1.77 | 3.03 | 3.63 | 7.23 | 1 / 24 |
| `cedar` | **1.17** | — | — | 2.32 | 4.03 | 3.83 | 10.99 | 1 / 16 |
| `con-leche` | **0.92** | — | — | 2.07 | 3.28 | 4.28 | 8.68 | 1 / 20 |
| `navier-stokes-euler` | **1.92** | — | — | 9.81 | 9.90 | 6.29 | 19.27 | 1 / 19 |
| `cslib` | **3.23** | 4.35 | 5.73 | 7.14 | 9.76 | 18.43 | 30.18 | 1 / 23 |
| `mathlib` | **8.50** | 10.80 | 10.90 | 18.72 | 22.04 | 36.63 | 83.37 | 1 / 22 |

### 命令数（G、`instructions:u`）

| データセット | `aitp` | `slean` | `rpylean` | `gruszka` | `diesis` | `kefir` | `hyperlean` | 全チェッカー中の `aitp` の順位 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `init-prelude` | 0.10 | 0.21 | 0.16 | 0.19 | 0.13 | 0.35 | 0.09 | 4 / 24（最小は `lean-meat` 0.07） |
| `reachability` | 4.87 | — | — | 9.95 | 7.20 | 10.61 | 5.63 | 3 / 20（最小は `lean-meat` 4.65） |
| `init` | 12.90 | 21.08 | 23.21 | 25.58 | 9.00 | 31.15 | 11.68 | 5 / 24（最小は `lean-meat` 6.28） |
| `std` | 22.54 | 36.11 | 41.13 | 41.60 | 15.74 | 61.86 | 21.79 | 5 / 24（最小は `lean-meat` 10.94） |
| `cedar` | 32.89 | — | — | 56.65 | 24.54 | 83.51 | 30.50 | 5 / 16（最小は `lean-meat` 13.90） |
| `con-leche` | 25.58 | — | — | 48.05 | **24.48** | 72.46 | 30.10 | 3 / 20 |
| `navier-stokes-euler` | 57.10 | — | — | 111.60 | 34.57 | 132.03 | 55.30 | 6 / 19（最小は `lean-meat` 33.73） |
| `cslib` | 85.88 | 119.97 | 135.55 | 149.09 | 56.33 | 265.71 | 86.47 | 5 / 23（最小は `lean-meat` 42.84） |
| `mathlib` | 237.62 | 325.85 | 371.02 | 410.58 | 148.39 | 725.76 | 262.01 | 5 / 22（最小は `lean-meat` 132.64） |

### 最大 RSS（MiB）

| データセット | `aitp` | `slean` | `rpylean` | `gruszka` | `diesis` | `kefir` | `hyperlean` | 全チェッカー中の `aitp` の順位 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `init-prelude` | **7** | 194 | 15 | 176 | 59 | 11 | 20 | 1 / 24 |
| `reachability` | **58** | — | — | 856 | 653 | 418 | 380 | 1 / 20 |
| `init` | **162** | 652 | 183 | 423 | 1264 | 337 | 325 | 1 / 24 |
| `std` | **201** | 949 | 293 | 531 | 1837 | 608 | 484 | 1 / 24 |
| `cedar` | **223** | — | — | 524 | 2268 | 662 | 547 | 1 / 16 |
| `con-leche` | **277** | — | — | 449 | 2069 | 840 | 586 | 1 / 20 |
| `navier-stokes-euler` | **346** | — | — | 653 | 2166 | 811 | 932 | 1 / 19 |
| `cslib` | **408** | 1906 | 951 | 1117 | 3469 | 1092 | 1604 | 1 / 23 |
| `mathlib` | **816** | 3604 | 2022 | 1984 | 6100 | 2380 | 3610 | 1 / 22 |

9 件すべてで、経過時間と最大 RSS は `aitp` が最小です。命令数はそうではなく、1 スレッドの `lean-meat`・`bee-lean` や 8 スレッドの `diesis` のほうが少なく済んでいます。この 3 つの RSS は `mathlib` で 6〜10 GiB です。

## 小規模パフォーマンステスト（`init-prelude` + `perf/*` 全 55 件）

アルゴリズム上の病理ケース（深い β 鎖、捨てられる引数、射影の遅延展開、構造体 η、大規模行列積、`grind` 環・体簡約など）を集めた 55 件の合計です。同じ公開結果から、55 件すべてに判定を出したチェッカーのうち、合計時間が短い 8 つを載せます。

| チェッカー | 合計時間 | 合計命令数 | 最大 RSS | 平均 RSS |
|---|---:|---:|---:|---:|
| **`aitp`** | **2.07 s** | **20.49 G** | **129.2 MiB** | **11.8 MiB** |
| `kefir` | 8.86 s | 33.82 G | 591.4 MiB | 31.1 MiB |
| `gruszka` | 10.53 s | 66.32 G | 1129.0 MiB | 209.5 MiB |
| `bee-lean` | 11.74 s | 29.80 G | 3372.7 MiB | 255.5 MiB |
| `rpylean` | 13.04 s | 88.09 G | 956.6 MiB | 67.6 MiB |
| `nano-lean` | 13.15 s | 90.67 G | 3710.2 MiB | 353.1 MiB |
| `lean-meat` | 15.81 s | 25.75 G | 3374.0 MiB | 259.1 MiB |
| `diesis` | 21.54 s | 138.73 G | 1955.0 MiB | 301.4 MiB |

## v0.1.0 までの改善

この Wiki の初版が扱った `de05f38`（2026-12-20）と v0.1.0 を、同じ `c4-standard-8`・PGO・既定設定で比べた値です。

| データセット | 時間 | 命令数 | 最大 RSS |
|---|---:|---:|---:|
| `reachability` | 0.21 → **0.20 s** | 4.85 → **4.96 G** | 76.1 → **62.1 MiB** |
| `init` | 0.97 → **0.50 s** | 19.61 → **12.92 G** | 215.4 → **162.5 MiB** |
| `std` | 1.57 → **0.89 s** | 34.43 → **22.53 G** | 252.0 → **200.9 MiB** |
| `cedar` | 1.87 → **1.34 s** | 41.83 → **33.06 G** | 272.0 → **222.5 MiB** |
| `con-leche` | 1.82 → **1.08 s** | 45.14 → **27.27 G** | 372.6 → **289.4 MiB** |
| `navier-stokes-euler` | 3.18 → **2.25 s** | 65.12 → **57.14 G** | 441.0 → **338.1 MiB** |
| `cslib` | 4.79 → **3.59 s** | 102.99 → **85.90 G** | 493.9 → **405.5 MiB** |
| `mathlib` | 12.47 → **9.57 s** | 282.30 → **237.74 G** | 875.4 → **817.8 MiB** |
| **9 件合計 / 最大** | 26.91 → **19.44 s** | 596.39 → **481.61 G** | 875.4 → **817.8 MiB** |

主な要因は次の通りです。

- **等価判定と展開**: 正確な自由変数マスクと union-find（`con-leche` の命令数 −15%）、[派生規則](/kernel/derived-rules.md)、構造体の 1 フィールドだけを読む射影。
- **並列化**: `init` を 8 スレッドへ、1 回に受け取る宣言の連続区間を長く、末尾での作業の横取り、Compaction のマーク付けと Seed 分類の並列化。
- **メモリ**: 8 スレッド時のヒープ縮小、式 400 万個からの分割、名前とタスクのファイル退避。

## 最適化によるブレイクスルーの軌跡

どの技術がどれだけ効いたかを振り返ると、単一の「銀の弾丸」ではなく、フェーズごとの支配的ボトルネックを順に潰した積み重ねであることがわかります。

```mermaid
flowchart TD
  S1["初期段階: NbE + 共有ヒープ + 16B Node<br/>mathlib ~3.5+ GiB / 共有ヒープ競合 +14% 命令増"] --> S2["フェーズ1: 8B Packed Node + 専有2層 Heap + 遅延メタ<br/>共有競合解消・ヒープ単価半減"]
  S2 --> S3["フェーズ2: O_TMPFILE 分割 Compaction + スライディング退避<br/>nse 440 MiB / cslib 494 MiB / mathlib 1855 MiB"]
  S3 --> S4["フェーズ3: h_reduce_nat 展開順修正 + 小型39 fixture PGO<br/>con-leche 4.7GBクラッシュ → 1.77s / 504 MiB、合計 -11.7 G 命令"]
  S4 --> S5["フェーズ4: ScannedDecl 12-bit lp_len + CompactRemap + 8M閾値<br/>mathlib 1855→875 MiB・15.8→12.47s・351→282G命令"]
  S5 --> S6["フェーズ5 (v0.1.0): 正確な変数マスク + union-find + 派生規則 + ヒープ縮小<br/>mathlib 875→818 MiB・12.47→9.57s・282→238G命令"]
```

特にフェーズ 4 の教訓は象徴的です。`AITP_DIAG=basic` で 1 秒ごとの RSS を観測したことで、「`mathlib` のチェック中 RSS はすでに 962 MB しかないのに、ロード時だけ 1494 MB に跳ねている」異常を即座に発見し、Lean 4.38 の `def` にある 64 個の `levelParams` が 6-bit 上限で並列ローダをフォールバックさせていた根本原因に到達しました。**推測ではなく計測でボトルネックを特定する**ことの威力を示す好例です。

## 関連ページ

- 並列ローダのフォールバック修正詳細: [並列 NDJSON ローダと SWAR/SIMD](/ingestion/parallel-ndjson.md)
- プロファイリング基盤: [セルフホスト PGO・非 PIE 静的リンク・計測](/build/pgo-static-link.md)

## 参考文献

1. Brendan Gregg. *Systems Performance: Enterprise and the Cloud* (2nd ed.). Addison-Wesley, 2020. https://www.brendangregg.com/systems-performance-2nd-edition-book.html
2. Linux `perf_event_open(2)` & `perf-stat(1)` manual pages. https://man7.org/linux/man-pages/man1/perf-stat.1.html
3. Emery Berger et al. *Stabilizer: Statistically Sound Performance Evaluation*. ASPLOS 2013. https://dl.acm.org/doi/10.1145/2451116.2451141
4. Tomas Kalibera, Richard Jones. *Rigorous Benchmarking in Reasonable Time*. ISMM 2013. https://doi.org/10.1145/2464157.2464160
5. Lean Kernel Arena live benchmark site. https://arena.lean-lang.org/
