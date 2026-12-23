---
layout: entry
title: AITP 高速化技術 Wiki
description: Rust 製 Lean 4 独立カーネル AITP の高速化・省メモリ設計を、実装コード・データ構造・Linux 仮想記憶制御・実測ベンチマークとともに詳説する技術 Wiki。
hero:
  text: AITP 高速化技術 Wiki
  tagline: Mathlib 82万宣言を 8.50 秒・816 MiB で完全検証する Rust 製 Lean 4 独立カーネルの内部実装
  actions:
    - theme: brand
      text: 全体アーキテクチャを読む
      link: architecture/overview.md
    - theme: alt
      text: Arena 実測データを見る
      link: architecture/benchmarks.md
    - theme: alt
      text: AITP リポジトリ (GitHub)
      link: https://github.com/wogikaze/AITP
features:
  - icon: "mdi:lightning-bolt"
    title: SWAR / SIMD 並列 NDJSON ローダ
    details: "6.7 GB の Mathlib エクスポートを末尾プローブ＋チャンク分割し、SWAR / SIMD 数値パースと AVX2/SSE2 スキャンで直接 Arena に流し込む。"
    link: ingestion/parallel-ndjson.md
  - icon: "mdi:memory"
    title: 8B パック式と Rank ビットベクタ Compaction
    details: "全ノードを 64-bit ワードに圧縮し、全体の約8割を占める証明専用式を O_TMPFILE 分割 VMA へ退避。CompactRemap で再番号付けの表を 4 B/node から 0.1875 B/node に削減。"
    link: memory/compaction-rank.md
  - icon: "mdi:cpu-64-bit"
    title: 2 層ハッシュコンシング検査器 hc & Copying-GC fast_eval
    details: "非アトミックなワーカー専有 2 層ヒープ、59-bit の自由変数マスクによる未使用束縛スキップ、よく展開される定義の派生規則、記号検証付き Copying-GC 高速評価器。"
    link: kernel/hc-engine.md
  - icon: "mdi:wrench-outline"
    title: セルフホスト PGO と非 PIE 静的 glibc リンク
    details: "2モード PGO 学習と crtbeginS.o 差し替えによる .eh_frame 40万命令の起動オーバーヘッド排除。"
    link: build/pgo-static-link.md
---

## 本 Wiki について

Rust 製 Lean 4 独立カーネル **[AITP](https://github.com/wogikaze/AITP)** の高速化・省メモリ技術を、実装コードをもとに解説する技術者向け Wiki です。内容は **[v0.1.0](https://github.com/wogikaze/AITP/releases/tag/v0.1.0)**（`7606ef4`）に対応し、ソースへのリンクもこのタグを指します。

[Lean Kernel Arena](https://arena.lean-lang.org/)（Lean 4.38.0-rc1、全 505 テスト）の 2026-12-23 の公開結果では、誤判定・判定保留は 0 件です。大型 9 件のすべてで、**経過時間と最大 RSS は全チェッカー中で最小**でした。命令数は 3〜6 番目で、最小ではありません。

### 代表ベンチマーク（GCE `c4-standard-8`・PGO・8 スレッド）

| データセット | 時間 | 命令数 (`instructions:u`) | 最大 RSS |
|---|---:|---:|---:|
| `reachability` | 0.20 s | 4.96 G | 62.1 MiB |
| `init` | 0.50 s | 12.92 G | 162.5 MiB |
| `std` | 0.89 s | 22.53 G | 200.9 MiB |
| `cedar` | 1.34 s | 33.06 G | 222.5 MiB |
| `con-leche` | 1.08 s | 27.27 G | 289.4 MiB |
| `navier-stokes-euler` | 2.25 s | 57.14 G | 338.1 MiB |
| `cslib` | 3.59 s | 85.90 G | 405.5 MiB |
| `mathlib` | 9.57 s | 237.74 G | 817.8 MiB |
| **大型 9 件合計 / 最大** | **19.44 s** | **481.61 G** | **817.8 MiB** |

2 回以上の計測の中央値です。Arena の計測機では `mathlib` が 8.50 s でした。他のチェッカーとの比較は[ベンチマーク手法と Arena 実測](/architecture/benchmarks.md)にあります。

### 章構成

1. **アーキテクチャと計測**: [全体パイプラインと性能モデル](/architecture/overview.md) / [ベンチマーク手法と Arena 実測](/architecture/benchmarks.md)
2. **入力パイプライン**: [並列 NDJSON ローダと SWAR/SIMD](/ingestion/parallel-ndjson.md) / [mmap スライディング先読みと解放](/ingestion/mmap-readahead.md) / [32 シャード Name/Level インターニング](/ingestion/name-level-interning.md)
3. **メモリ表現と RSS 最小化**: [8B パック式表現と SoA メタデータ](/memory/packed-arena.md) / [Compaction と Rank ビットベクタ](/memory/compaction-rank.md) / [スライディング退避と 2 層ワーカーヒープ](/memory/sliding-eviction.md) / [アロケータ戦略と THP 制御](/memory/allocator-thp.md)
4. **カーネル実行最適化**: [ハッシュコンシング検査器 `hc`](/kernel/hc-engine.md) / [派生規則とフィールドの直接読み出し](/kernel/derived-rules.md) / [遅延 δ 簡約・投機的等価判定・Nat 展開順](/kernel/lazy-delta-defeq.md) / [Copying-GC 評価器 `fast_eval` と健全性検証](/kernel/fast-eval.md) / [並列スケジューラと順序独立保証](/kernel/parallel-scheduler.md)
5. **ビルド・資料**: [セルフホスト PGO・非 PIE 静的リンク・計測](/build/pgo-static-link.md) / [参考文献・関連プロジェクト一覧](/references.md)
