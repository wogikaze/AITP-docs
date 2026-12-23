import { defineConfig } from "vite";
import { oxContent, defineTheme, defaultTheme } from "@ox-content/vite-plugin";

export default defineConfig(() => {
  const base = process.env.AITP_DOCS_BASE ?? "/";
  const siteUrl = process.env.AITP_DOCS_SITE_URL ?? "https://wogikaze.github.io/AITP-docs";

  return {
    base,
    plugins: [
      oxContent({
        srcDir: "docs",
        outDir: "dist",
        base,
        gfm: true,
        tables: true,
        taskLists: true,
        strikethrough: true,
        footnotes: true,
        highlight: true,
        mermaid: true,
        math: true,
        docs: false,
        toc: true,
        tocMaxDepth: 3,
        search: { indexFormat: "compact" },
        ssg: {
          siteName: "AITP 高速化技術 Wiki",
          siteUrl,
          pagination: true,
          breadcrumbs: true,
          markdownSource: { copy: true },
          notFound: true,
          theme: defineTheme({
            extends: defaultTheme,
            aside: true,
            nav: [
              { text: "概要", link: `${base}architecture/overview/` },
              { text: "入力・並列ロード", link: `${base}ingestion/parallel-ndjson/` },
              { text: "メモリ・RSS", link: `${base}memory/packed-arena/` },
              { text: "カーネル最適化", link: `${base}kernel/hc-engine/` },
              { text: "参考文献", link: `${base}references/` },
              { text: "GitHub", link: "https://github.com/wogikaze/AITP" },
            ],
            footer: {
              message:
                'AITP is released under the <a href="https://github.com/wogikaze/AITP/blob/main/LICENSE">Apache-2.0 License</a>. Built with <a href="https://github.com/ubugeeei-prod/ox-content">ox-content</a>.',
              copyright: "Copyright © 2026 wogikaze",
            },
            sidebar: [
              {
                text: "1. アーキテクチャと計測",
                items: [
                  { text: "全体パイプラインと性能モデル", link: "/architecture/overview.md" },
                  { text: "ベンチマーク手法と Arena 実測", link: "/architecture/benchmarks.md" },
                ],
              },
              {
                text: "2. 入力パイプラインと並列ローダ",
                items: [
                  { text: "並列 NDJSON ローダと SWAR/SIMD", link: "/ingestion/parallel-ndjson.md" },
                  { text: "mmap スライディング先読みと解放", link: "/ingestion/mmap-readahead.md" },
                  { text: "32 シャード Name/Level インターニング", link: "/ingestion/name-level-interning.md" },
                ],
              },
              {
                text: "3. メモリ表現と RSS 最小化",
                items: [
                  { text: "8B パック式表現と SoA メタデータ", link: "/memory/packed-arena.md" },
                  { text: "Compaction と Rank ビットベクタ", link: "/memory/compaction-rank.md" },
                  { text: "スライディング退避と 2 層ワーカーヒープ", link: "/memory/sliding-eviction.md" },
                  { text: "アロケータ戦略と THP 制御", link: "/memory/allocator-thp.md" },
                ],
              },
              {
                text: "4. カーネル実行と等価判定最適化",
                items: [
                  { text: "ハッシュコンシング検査器 hc の設計", link: "/kernel/hc-engine.md" },
                  { text: "派生規則とフィールドの直接読み出し", link: "/kernel/derived-rules.md" },
                  { text: "遅延 δ 簡約・投機的等価判定・Nat 展開順", link: "/kernel/lazy-delta-defeq.md" },
                  { text: "Copying-GC 評価器 fast_eval と健全性検証", link: "/kernel/fast-eval.md" },
                  { text: "並列スケジューラと順序独立保証", link: "/kernel/parallel-scheduler.md" },
                ],
              },
              {
                text: "5. ビルド・プロファイリング・資料",
                items: [
                  { text: "セルフホスト PGO・非 PIE 静的リンク・計測", link: "/build/pgo-static-link.md" },
                  { text: "参考文献・関連プロジェクト一覧", link: "/references.md" },
                ],
              },
            ],
          }),
        },
      }),
    ],
    build: {
      ssr: false,
      outDir: "dist",
    },
  };
});
