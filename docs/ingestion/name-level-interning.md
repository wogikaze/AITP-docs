---
title: 32 シャード並列 Name インターニングと Universe Level 圧縮
description: 未使用バインダ名のスキップ、16 バイト CompactRawName、32 シャード並列文字列インターニング、Levels 単要素・2要素高速キャッシュと 4 バイト Params 表現。
---

# 32 シャード並列 Name インターニングと Universe Level 圧縮

`mathlib.ndjson` には **476 万個以上** の名前レコード (`{"in": ...}`) が含まれます。しかし、その大半は `lam` / `forallE` のローカル変数名であり、型検査の soundness には一切関与しません（de Bruijn インデックスだけで意味が決まります）。

すべての名前を文字列連結して `HashMap<String, u32>` にインターニングすると、数百 MiB のヒープ確保とシングルスレッドのボトルネックが発生します。AITP は [src/reader/loader.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/reader/loader.rs) と [src/arena/name.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/arena/name.rs) で **遅延マーク＋32 シャード並列インターニング** と **Level/Params 圧縮** を行っています。

## 1. 16 バイト `CompactRawName` とワーカー専有バイトスラブ

フェーズ 1 のチャンク並列スキャン中、名前レコードの階層構造（`pre` + `str` または `num`）は一切連結せず、16 バイトの `CompactRawName` として事前に THP 確保した `RawNameSlab` へ直接書き込みます。文字列本体は各ワーカー専有の単一バイト配列 `WorkerScratch::name_bytes: Vec<u8>` に追記するだけなので、**スキャン中の `malloc` はほぼゼロ**です。

```rust
/// 16 バイト・Copy の生名前ノード
/// - 文字列セグメント: len != u32::MAX → &name_slabs[slab][off_or_num..off_or_num + len]
/// - 数値セグメント:   len == u32::MAX → u64 = off_or_num | (slab << 32)
#[derive(Clone, Copy)]
pub(crate) struct CompactRawName {
    pub(crate) parent: u32,
    pub(crate) off_or_num: u32,
    pub(crate) len: u32,
    pub(crate) slab: u32,
}
```

名前レコードは、式ではないレコードの約半分を占めます。v0.1.0 では式と同じ高速スキャナが直接読み、文字列は 16 バイトずつ「コピーしながら終端とエスケープを調べる」1 本のループで取り込みます。

### Lean 名前の一意エンコーディング（衝突防止）

Lean の階層名では `Foo.1`（数値セグメント）と `Foo."1"`（文字列セグメント）、あるいはドットを含む文字列セグメントを厳密に区別する必要があります（`good/other/names-same-spelling.ndjson`）。AITP は各セグメントを長さプレフィックス付きの無曖昧形式（文字列は `s<len>:<bytes>`、数値は `n<digits>;`）にフォーマットすることで、単一のフラット文字列として安全にハッシュ・比較できます。

## 2. 参照マーク (`needed_in`) による未使用バインダ名のスキップ

フェーズ 2a では、実際に型検査で必要な名前（`Const`・`Proj`・`Level::Param`・宣言名・`levelParams`・帰納型のコンストラクタ／リカーサ名）だけを並列に `needed_in[id].store(1, Relaxed)` でマークします。

`lam` / `forallE` / `letE` の束縛変数名は一切マークされないため、**全 476 万名前のうち実際にフォーマット＆インターニングされるのは約 2 割強（約 100 万名前）だけ**になります。不要な 350 万件以上の名前は文字列化すら行わずにスキップされます。

## 3. 32 シャード並列インターニング (`resolve_names_parallel`)

マークされた名前群をシングルスレッドでインターニングするのではなく、`STR_SHARDS = 32` 個のシャードへ分割して並列処理します。

```mermaid
flowchart LR
  A["needed_in で絞られた名前ID群"] --> B["並列フォーマット & ハッシュ<br/>shard = str_shard(hash) (0..32)"]
  B --> C["32 シャード並列重複排除<br/>各シャードが独立に bump slab + HashMap を構築"]
  C --> D["プレフィックス和で連番 ID 付与<br/>Name::install_parallel_shards()"]
```

フェーズ 2b 終了直後に一時データ（`raw_names_slab`・`name_slabs`・`needed_backing`）を即座に `drop` し、さらに `Kernel::seed()` 後は **`Name` インターナの検索用ハッシュ表 (`ids`) を必要最小限の特殊定数だけ残して `prune_name_index` で破棄**します。これにより、`Name::as_str()` のフラット配列参照だけを残しつつ数十 MiB のハッシュ表メモリを回収できます。

```rust
#[inline(always)]
pub fn as_str(&self) -> &'static str {
    let (ptr, len) = BASE_NAME_VALUES.get(); // thread_local キャッシュ
    if self.0 < len {
        return unsafe { *ptr.add(self.0 as usize) };
    }
    Self::as_str_slow(self.0)
}
```

### 検査中は名前そのものをファイルへ追い出す

型検査は名前を ID で比べるので、名前の文字列が要るのはエラー表示など一部だけです。それでも `mathlib` では、文字列が 50 MiB、その表が 13 MiB、検査タスクの配列が 26 MiB、常駐したままでした。

v0.1.0 では、これ以上書き込まれないことが決まった時点で `move_to_file` が内容を無名の一時ファイルへ写し、**同じアドレスに `MAP_PRIVATE | MAP_FIXED` で貼り直します**。既存のポインタや `&'static str` はそのまま有効です。検査中は一定間隔で `MADV_DONTNEED` を呼び、読まれたページも再び手放します。この処理は glibc ビルドだけで行い、合計 1 MiB 未満なら何もしません。

## 4. `Univ` / `Levels` のキャッシュ階層と 4 バイト `Params`

Lean の定数適用 `Const(name, us)` では、宇宙レベル列 `us` の大半が「長さ 0（`[]`）」「長さ 1（`[u]`）」「長さ 2（`[u, v]`）」です。AITP はこれを 3 段階で高速化しています。

1. **長さ 0**: 定数 `Levels::EMPTY` を無条件返却。
2. **長さ 1**: `used_single[u]` が立ったレベル ID だけ `single_levels[u] = Levels::from_univs(&[resolved_levels[u]])` を事前構築し、パッチフェーズで **O(1) 配列参照（ハッシュ計算ゼロ）**。
3. **長さ 2 以上**: フェーズ 2a の並列パス内でチャンクごとに `seen: HashMap<&[u32], u32>` で重複排除し、長さ 2 は専用 `pair_cache: HashMap<(u32, u32), Levels>` で解決することで、グローバルの `Levels` インターナへのロック・検索回数を 1 桁以上減らしています。

また、各宣言の宇宙パラメータ列 `Params` は、グローバルの `ParamListTable` にインターニングした **4 バイトの `Copy` ハンドル** として保持されます。上位 4 bit に長さ、下位 28 bit にインデックスを詰めることで、`FastConst`（32 バイト）や `Task`（32 バイト）の中にヒープポインタ無しで埋め込めます。

```rust
const PARAM_LEN_SHIFT: u32 = 28;
const PARAM_INDEX_MASK: u32 = (1u32 << PARAM_LEN_SHIFT) - 1;
```

宇宙レベルの生成では、同じ束縛の `succ` / `max` / `imax` が何度も現れます。直近に作った 2048 個を小さな表に覚え、インターナの検索を減らしています。

## 関連ページ

- 前章: [mmap スライディング先読みと解放](/ingestion/mmap-readahead.md)
- 次章: [8B パック式表現と SoA メタデータ](/memory/packed-arena.md)

## 参考文献

1. Aleksey Kladov (matklad). *Fast and Simple Rust Interner*. https://matklad.github.io/2020/03/22/fast-simple-rust-interner.html
2. `rustc_span::symbol` — Rust compiler string interning architecture. https://rustc-dev-guide.rust-lang.org/
3. `lean4export` — Name & Level record specification. https://github.com/leanprover/lean4export
4. Mario Carneiro. *Lean4Lean: Environment & Universe Level representation*. https://github.com/digama0/lean4lean
