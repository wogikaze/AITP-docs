---
title: 全体パイプラインと性能モデル
description: AITP の 4 段パイプライン構成、時間・命令数・RSS の 3 軸を同時に最小化する設計原則、他カーネル実装との比較。
---

# 全体パイプラインと性能モデル

Lean 4 の独立カーネル（external kernel checker）は、elaboration 済みの証明項と宣言列（`lean4export` NDJSON 形式 3.1/3.2 またはバイナリ形式 Susz）を受け取り、依存型理論（Calculus of Inductive Constructions + 宇宙多相 + 商型 + リテラル規則）に照らして健全性を独立に検証するプログラムです。

最大のベンチマークである `mathlib` の NDJSON エクスポートは **約 6.7 GB・1.13 億式ノード・82 万宣言** に達します。この規模では「型理論のアルゴリズム」だけでは戦えず、**ファイル I/O・並列パース・メモリ表現・OS ページキャッシュ・キャッシュ階層・コンパイラ最適化** の全層を一貫設計する必要があります。

## 4 段パイプラインの全体像

AITP は大規模入力（1 MiB 以上の通常ファイル）を以下の 4 段パイプラインで処理します。

```mermaid
flowchart LR
  A["1. 並列ロード<br/>parallel_ndjson / susz<br/>mmap + SWAR/SIMD + 32-shard Name"] --> B["2. Compaction<br/>永続ノード(RAM) / 証明ノード(O_TMPFILE)<br/>CompactRemap (0.1875 B/node)"]
  B --> C["3. Seed 凍結<br/>Arc&lt;Arena&gt; + FastConst<br/>冗長テーブル破棄"]
  C --> D["4. 並列型検査<br/>ワーカー専有 2層 Heap + hc + fast_eval<br/>スライディング MADV_DONTNEED"]
```

各フェーズの責務と、`mathlib`（6.7 GB / GCE `c4-standard-8`）での実測内訳は次の通りです。

| フェーズ | 主な処理 | 所要時間目安 | ピーク RSS 支配要因 |
|---|---|---:|---|
| 1. 並列ロード | 末尾プローブ、チャンク並列スキャン、Name/Level 解決、プレースホルダパッチ | ~1.5 s | `RawNameSlab`・チャンクパッチ配列・`O_TMPFILE` 逐次退避 |
| 2. Compaction | 永続ルート到達性解析、`CompactRemap` 構築、2 領域再配置、メタデータ並列充填 | ~1.0 s | 永続ノード (~20%)・`CompactRemap` (~41 MiB) |
| 3. Seed 凍結 | `env` / `heights` の破棄、`FastConst` 密配列化、Name インデックス剪定 | < 0.05 s | 共有 `Arc<Arena>`・`FastConst` |
| 4. 並列型検査 | 最大 8 ワーカーでの `hc` / `fast_eval` 検査 + ギャップ退避 | ~9.9 s | 永続ノード + 8 ワーカーの 2 層 `Heap` + アクティブ窓 |

## 入口ディスパッチとサイズ連動戦略

AITP は 1 KiB の単体テストから 6.7 GB の `mathlib` まで同じバイナリで最速になるよう、ファイルサイズに応じた段階的ディスパッチを行います（[src/scheduler.rs](https://github.com/wogikaze/AITP/blob/main/src/scheduler.rs)）。

```rust
const FAST_SCAN_MIN: u64 = 1 << 20; // 1 MiB

fn default_threads(size: usize, skip: bool) -> usize {
    let all = std::thread::available_parallelism().map_or(1, |n| n.get().min(24));
    if skip || size == 0 {
        all.min(8)
    } else if size >= (512 << 20) {
        all.min(8)
    } else if size >= (2 << 20) {
        all.min(4)
    } else {
        1
    }
}
```

小規模ファイル（`< 1 MiB`）で並列ローダや `mmap`・`mimalloc` を使わない理由は明確です。

1. **起動コストの支配**: Lean Kernel Arena には 400 件以上の小規模テストがあり、1 件あたり 10〜50 ms・数十万命令で終わります。ここでスレッド起動や 2 MiB THP フォールトを起こすと、本体計算より起動・終了コストのほうが大きくなります。
2. **RSS の固定費**: ワーカー 1 本あたり専用の `Heap` とスレッドアリーナを持つため、2 MiB 未満は 1 スレッド、512 MiB 未満は最大 4 スレッドに抑えることで、`init`（215 MiB）や `reachability`（76 MiB）の RSS を極小に保ちます。

## 3 指標（時間・命令数・RSS）の同時最適化原則

独立カーネルの最適化では、3 指標がしばしばトレードオフになります。AITP は設計指針を次の 4 点に統一することで、3 指標の同時達成を実現しました。

| 設計原則 | 具体的な実装 | 時間 | 命令数 | RSS |
|---|---|---:|---:|---:|
| **表現を極限まで詰める** | 8 B パック `Node`、12 B `Memo`、0.1875 B/node `CompactRemap` | ◎ (L3 収容) | ◎ (ロード減) | ◎ (直接削減) |
| **8 割の証明ノードを物理 RAM から追い出す** | `O_TMPFILE` 分割 VMA + `MADV_DONTNEED` スライディング退避 | ○ (再パースなし) | ◎ (2 回読まない) | ◎ (-60% 以上) |
| **ワーカー間の同期をゼロにする** | スレッド専有 2 層 `Heap`（非アトミック・in-place リセット） | ◎ (キャッシュ競合 0) | ◎ (CAS/ロック 0) | ○ (サイズ連動上限) |
| **ホットパスとコールドパスを分離する** | `#[inline(never)]` ミス経路分離・20-bit `bvar_mask`・`fast_eval` 分離 | ◎ (分岐予測・スピル減) | ◎ (無駄展開回避) | ◎ (Tier-1 短期解放) |

## 他カーネル実装とのアーキテクチャ比較

Lean 4 独立カーネルの設計空間では、入力形式・等価判定アルゴリズム・メモリ管理の組み合わせによって大きく特性が分かれます。

| カーネル | 言語 | 入力処理 | 等価判定エンジン | 証明メモリ管理 | 特徴 |
|---|---|---|---|---|---|
| **Official (`leanchecker`)** | C++ | 逐次 JSON | 遅延 δ 簡約（置換ベース） | 環境常駐 | 参照実装・単スレッド |
| **`gruszka`** | Rust | `susz pack` で事前バイナリ化 | NbE + ハッシュコンシング | Susz 遅延ブロック読込 | 4 スレッド・高いキャッシュ局所性 |
| **`kefir`** | Rust | ストリーミング NDJSON | 共有遅延評価器 | 証明ごとの即時解放 | 8 スレッド・極小 RSS 志向 |
| **`pestka`** | Aver→Rust | `susz pack` で事前バイナリ化 | 置換ベース遅延マシン | Susz 遅延ブロック読込 | 4 スレッド・規則導出最適化 |
| **`AITP`** | Rust | **NDJSON 直接並列スキャン**（Susz も対応） | **ハッシュコンシング遅延 δ (`hc`) + Copying-GC (`fast_eval`)** | **`O_TMPFILE` 分割 Compaction + スライディング `MADV_DONTNEED`** | **最大 8 スレッド・3 指標すべてトップ** |

AITP の最大の特徴は、**NDJSON を別フォーマットへ変換せず 1 パスで並列スキャンしつつ、`O_TMPFILE` と `MADV_DONTNEED` により再パース無しで証明ノードの RSS だけを解放する点**にあります。これにより、`kefir` のように再計算コストで命令数を膨らませることも、`gruszka` のように `susz pack` 変換や大きな常駐メモリを抱えることも回避しています。

## 関連ページ

- 次章: [ベンチマーク手法と Arena 実測](/architecture/benchmarks.md)
- ロード詳細: [並列 NDJSON ローダと SWAR/SIMD](/ingestion/parallel-ndjson.md)
- メモリ詳細: [Compaction と Rank ビットベクタ](/memory/compaction-rank.md)

## 参考文献

1. Leonardo de Moura, Sebastian Ullrich. *The Lean 4 Theorem Prover and Programming Language*. CADE-28, LNCS 12699, pp. 625–635, 2021. https://lean-lang.org/papers/lean4.pdf
2. Mario Carneiro. *Lean4Lean: Towards a Verified Typechecker for Lean, in Lean*. IJCAR 2024 / arXiv:2403.14064. https://arxiv.org/abs/2403.14064
3. Lean Kernel Arena (official benchmark suite & harness). https://github.com/leanprover/lean-kernel-arena
4. `lean4export` — Lean 4 environment exporter (NDJSON format 3.1 / 3.2). https://github.com/leanprover/lean4export
5. Gruszka (Rust NbE Lean 4 kernel). https://github.com/jasisz/gruszka
6. Kefir (Rust streaming Lean 4 kernel). https://github.com/dmitrykorolev/kefir
7. Pestka (Aver→Rust substitution-based Lean 4 kernel). https://github.com/jasisz/pestka
8. Leck-kernel (hash-consed Lean 4 kernel design inspiration for `hc`). https://github.com/leanprover/lean-kernel-arena
