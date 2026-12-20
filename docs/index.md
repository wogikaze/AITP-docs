---
layout: entry
title: AITP 高速化技術 Wiki
description: Rust 製 Lean 4 独立カーネル AITP の高速化・省メモリ設計を、実装コード・データ構造・Linux 仮想記憶制御・実測ベンチマークとともに詳説する技術 Wiki。
hero:
  text: AITP 高速化技術 Wiki
  tagline: Mathlib 82万宣言を 12.47秒・282G命令・875 MiB で完全検証する Rust 製 Lean 4 独立カーネルの内部実装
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
    details: "6.7 GB の Mathlib エクスポートを末尾プローブ＋チャンク分割し、8バイト SWAR 数値パースと AVX2/SSE2 スキャンで直接 Arena に流し込む。"
    link: ingestion/parallel-ndjson.md
  - icon: "mdi:memory"
    title: 8B パック式と Rank ビットベクタ Compaction
    details: "全ノードを 64-bit ワードに圧縮し、全体の約8割を占める証明専用式を O_TMPFILE 分割 VMA へ退避。CompactRemap で再番号付けメモリを 880 MiB → 41 MiB に削減。"
    link: memory/compaction-rank.md
  - icon: "mdi:cpu-64-bit"
    title: 2 層ハッシュコンシング検査器 hc & Copying-GC fast_eval
    details: "非アトミックなワーカー専有 2 層ヒープ、20-bit bvar マスクによる未使用束縛スキップ、記号検証付き Copying-GC 高速評価器で 282G 命令を達成。"
    link: kernel/hc-engine.md
  - icon: "mdi:wrench-outline"
    title: セルフホスト PGO と非 PIE 静的 glibc リンク
    details: "2モード PGO 学習と crtbeginS.o 差し替えによる .eh_frame 40万命令の起動オーバーヘッド排除。全465テスト誤判定0・保留0。"
    link: build/pgo-static-link.md
---

## 本 Wiki について

本ドキュメントは、Rust 製 Lean 4 独立カーネル **[AITP](https://github.com/wogikaze/AITP)**（`v0.1.0` / `de05f38`）が [Lean Kernel Arena](https://arena.lean-lang.org/)（Lean 4.38.0-rc1、全 465 テスト）において、**経過時間・ユーザー空間命令数 (`instructions:u`)・最大 RSS の全 3 指標で全チェッカー中 1 位**を達成するために投入したシステムプログラミングおよび型検査アルゴリズムの高速化技術を、実装コードベースで解説する技術者向け Wiki です。

### 代表ベンチマーク（GCE `c4-standard-8`・PGO・交互実行）

| データセット | AITP 時間 | AITP 命令数 | AITP 最大 RSS | 対 `gruszka` (時間 / 命令 / RSS) | 対 `kefir` (時間 / 命令 / RSS) |
|---|---:|---:|---:|---:|---:|
| `init` | **0.97 s** | **19.61 G** | **215.4 MiB** | 0.76× / 0.69× / 0.47× | 0.46× / 0.50× / 0.88× |
| `std` | **1.57 s** | **34.43 G** | **252.0 MiB** | 0.78× / 0.75× / 0.45× | 0.31× / 0.42× / 0.94× |
| `cedar` | **1.87 s** | **41.83 G** | **272.0 MiB** | 0.63× / 0.68× / 0.39× | 0.29× / 0.39× / 0.89× |
| `con-leche` | **1.82 s** | **45.14 G** | **372.6 MiB** | 0.80× / 0.85× / 0.54× | 0.29× / 0.43× / 0.76× |
| `navier-stokes-euler` | **3.18 s** | **65.12 G** | **441.0 MiB** | 0.59× / 0.50× / 0.56× | 0.26× / 0.30× / 0.81× |
| `cslib` | **4.79 s** | **102.99 G** | **493.9 MiB** | 0.52× / 0.59× / 0.34× | 0.19× / 0.29× / 0.78× |
| `mathlib` | **12.47 s** | **282.30 G** | **875.4 MiB** | 0.51× / 0.60× / 0.31× | 0.21× / 0.29× / 0.71× |
| **大型 9 件合計 / 最大** | **26.91 s** | **596.39 G** | **875.4 MiB** | **0.55× / 0.61× / 0.31×** | **0.23× / 0.32× / 0.71×** |

### 章構成

1. **アーキテクチャと計測**: [全体パイプラインと性能モデル](/architecture/overview.md) / [ベンチマーク手法と Arena 実測](/architecture/benchmarks.md)
2. **入力パイプライン**: [並列 NDJSON ローダと SWAR/SIMD](/ingestion/parallel-ndjson.md) / [mmap スライディング先読みと解放](/ingestion/mmap-readahead.md) / [32 シャード Name/Level インターニング](/ingestion/name-level-interning.md)
3. **メモリ表現と RSS 最小化**: [8B パック式表現と SoA メタデータ](/memory/packed-arena.md) / [Compaction と Rank ビットベクタ](/memory/compaction-rank.md) / [スライディング退避と 2 層ワーカーヒープ](/memory/sliding-eviction.md) / [アロケータ戦略と THP 制御](/memory/allocator-thp.md)
4. **カーネル実行最適化**: [ハッシュコンシング検査器 `hc`](/kernel/hc-engine.md) / [遅延 δ 簡約・投機的等価判定・Nat 展開順](/kernel/lazy-delta-defeq.md) / [Copying-GC 評価器 `fast_eval` と健全性検証](/kernel/fast-eval.md) / [並列スケジューラと順序独立保証](/kernel/parallel-scheduler.md)
5. **ビルド・資料**: [セルフホスト PGO・非 PIE 静的リンク・計測](/build/pgo-static-link.md) / [参考文献・関連プロジェクト一覧](/references.md)
