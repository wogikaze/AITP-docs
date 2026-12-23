# AITP 高速化技術 Wiki

Rust 製 Lean 4 独立カーネル [AITP](https://github.com/wogikaze/AITP) の高速化・省メモリ技術をまとめた技術 Wiki です。内容は [v0.1.0](https://github.com/wogikaze/AITP/releases/tag/v0.1.0) に対応します。[ox-content](https://github.com/ubugeeei-prod/ox-content) で静的サイトを生成します。

## ローカルプレビュー

```sh
npm install
npm run dev
```

## 静的ビルド

```sh
npm run build
```

GitHub Pages 向けビルド:

```sh
AITP_DOCS_BASE=/AITP-docs/ npm run build
```
