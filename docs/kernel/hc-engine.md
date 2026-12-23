---
title: ハッシュコンシング検査器 hc の設計
description: NbE を廃してハッシュコンシング遅延 δ 簡約を採用した理由、Val/Scope/Env 表現、59-bit 自由変数マスクによる未使用引数 PLACEHOLDER 化、union-find、固定長 lossy キャッシュとコールドパス分離。
---

# ハッシュコンシング検査器 `hc` の設計

依存型理論の型検査器では、実行時間の 80% 以上が **定義的等価判定（`is_def_eq`）と弱頭部正規化（WHNF）** に費やされます。

初期の AITP は置換ベースカーネルと NbE (Normalization by Evaluation) を併用していましたが、現在は NbE をコードベースから完全に削除し、`leck-kernel` に着想を得た **ハッシュコンシング遅延 δ 簡約エンジン `hc`**（[src/kernel/hc/](https://github.com/wogikaze/AITP/tree/v0.1.0/src/kernel/hc)）単独で全 safe 宣言を検査しています。

## 1. なぜ NbE をやめてハッシュコンシング遅延 δ (`hc`) に統一したか

| 観点 | 置換ベース | 従来の NbE | AITP の `hc`（ハッシュコンシング遅延 δ） |
|---|---|---|---|
| **部分項の共有** | 置換のたびに DAG が木へ展開されやすい | 値生成時に共有が切れやすい | 全 `Val`・`Env` をインターニングし同一部分項は常に同一 `V: u32` |
| **等価判定の短絡** | 構文比較が再帰的に走る | 全正規化・quote コストが重い | **`a == b` の 1 命令比較で O(1) 即確定** |
| **δ 展開の制御** | Lean 参照カーネルと同じ高さ順遅延展開 | 積極展開になりやすく病理ケースに弱い | **Lean 参照カーネルと同一の高さ順遅延 δ 展開＋メモ化** |
| **型検査と等価の共有** | 型キャッシュが置換後に当たりにくい | 型推論とは別表現 | 同一 `V` 上に `ty`・`core`・`delta`・`wh` を 12 B `Memo` で一括共有 |

## 2. 値 `Val`・クロージャ `Scope`・環境 `Env` の表現

`hc` のすべての値は `u32` インデックス `type V = u32` で表現され、環境は `type Env = u32` でインターニングされます。

```rust
/// バインダ本体:
/// - 通常: 元の Arena 式と環境のクロージャ Scope(expr_raw, env)
/// - 抽象化済み: Scope(ABS | local_id, body_val)
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Scope(u32, u32);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Val {
    Sort(Univ),
    Local(u32, V),          // (一意 ID, 型)
    Const(Name, Levels),
    App(V, u32, u32),       // (関数頭部, args スラブ開始位置, 引数個数) — スパイン平坦化!
    Pi(V, Scope),
    Lam(V, Scope),
    Let(V, V, V),
    Proj(Name, u32, V),
    Nat(NatLit),
    Str(StrLit),
    ByteArray(ByteArrayLit),
}
```

### スパイン平坦化 (`App(head, args_off, arity)`)

通常の二項木表現 `App(App(App(f, a0), a1), a2)` では、リカーサ適用や定数適用を検査するたびに毎回スパインを辿って `Vec` に集め直す必要があります。`hc` は `App(head, args_off, arity)` として **関数頭部と全引数の連続スライスを 1 ノードに平坦化** してインターニングします。

これにより：
- リカーサの major premise 位置 `args[params + motives + minors + indices]` へのアクセスが **O(1) 配列参照**
- `h_head(v)` がループ無しで **O(1)**
- スパイン再構築に伴う一時 `Vec` 確保がゼロ

## 3. 59-bit の自由変数マスクによる未使用束縛変数の `PLACEHOLDER` 化

依存型の証明項では、非依存関数型 `A → B`（内部的には `Pi(A, B)` で `bvar 0` が `B` に現れない）や、使われない補題引数が大量に現れます。これらを律儀に環境 `Env` へ積むと、全く同じ式なのに「使わないスロットの値だけが異なる別環境」が大量生成され、ハッシュコンシングのヒット率が崩壊します。

`hc` は `Arena::metas` の **59-bit の正確な自由変数マスク** を使い、クロージャ構築時に本体が参照しない環境スロットをすべて定数 **`PLACEHOLDER: V = 1`** へ置き換えます（環境トリミング / projection）。

```rust
// 式 body が参照する自由 de Bruijn 変数だけを抽出し、
// 未使用スロットを PLACEHOLDER で潰した正規化環境を作る
const PLACEHOLDER: V = 1;
```

これにより：
- `fun (_ : A) => body` に異なる実引数 `x` と `y` を適用しても、生成される `Scope(body, env)` が **ビット単位で完全一致** し、`a == b` の O(1) 比較が即ヒットします。
- 引数自体を評価する前に「バインダがその引数を使わない」ことが分かるため、高コストな引数の不要な評価を回避できます（`perf/discarded-argument-chain` を 20 ms で突破）。

## 4. `#[inline(never)]` コールドパス分離と軽量キャッシュ設計

`h_eq`（等価判定）や `h_core`（コア WHNF）は 1 秒あたり数千万回呼ばれます。もしキャッシュミス時の重い比較ロジックを同じ関数内にインライン展開してしまうと、キャッシュヒット時にも大量のcallee-saved レジスタ退避（プロローグ／エピローグのスピル）が発生し、命令数が 10〜20% 膨らみます。

AITP では **ファストパス（`a == b`・キャッシュヒット）を最小限の `#[inline]` 関数に保ち、ミス経路を `#[inline(never)]` へ明示分離**しています（[src/kernel/hc/eq.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/kernel/hc/eq.rs)）。

```rust
#[inline]
fn h_eq_inner(&mut self, a: V, b: V) -> R<bool> {
    if a == b {
        return Ok(true); // 1 命令で即終了、レジスタスピルなし
    }
    let (lo, hi) = if a < b { (a, b) } else { (b, a) };
    if let Some(v) = self.hc.equal_get(lo, hi) {
        return Ok(v);    // 固定長キャッシュヒット時も最小命令
    }
    self.h_eq_after_miss(a, b, lo, hi)
}

#[inline(never)]
fn h_eq_after_miss(&mut self, a: V, b: V, lo: V, hi: V) -> R<bool> {
    // ウォーターマーク記録・h_compare 呼び出し・Tier-1 ロールバック・キャッシュ登録
    // ...
}
```

さらに、落としても健全性が壊れない等価キャッシュ（`equal`）などには、リサイズ・再ハッシュのコストが掛かる標準 `HashMap` ではなく、**エポック番号付き固定長オープンアドレス／lossy テーブル** を採用することで、リセット時の `memset` すら省略（エポック整数を `+1` するだけ）しています。

## 5. union-find で等しい値をまとめる

等価キャッシュが覚えるのは「この 2 つは等しい」という組だけです。`a ≡ b` と `b ≡ c` を確かめても、`a ≡ c` はもう一度比較することになります。

v0.1.0 は値の ID の上に **union-find** を持ち、等しいと分かった値を同じ組にまとめます。変換の成功だけでなく、`v` とその WHNF や δ 展開の結果も同じ組に入れます。キャッシュミス経路の最初で代表元を比べ、同じなら比較せずに `true` を返します。

```rust
let ra = self.hc.heap.uf_find(a);
let rb = self.hc.heap.uf_find(b);
if ra == rb {
    return Ok(true);
}
```

- **2 層ヒープとの整合**: 代表元には必ず Tier-0 の値を優先します。Tier-1 をリセットしても、残った Tier-0 の組は壊れません。ロールバック時は、捨てる範囲を指す親リンクを切ります。
- **効果**: `con-leche` の命令数が約 12% 減りました。`init` では約 0.2% の負担です。

## 6. `Stop` のゼロサイズ化

`hc` のエラー型 `struct Stop;` はデバッグ情報や文字列を持たない **0 バイトのユニット構造体（ZST）** にしています。これにより `Result<V, Stop>` は 8 バイト、`Result<bool, Stop>` はわずか 1 バイト（ニッチ最適化）に収まり、全再帰関数の戻り値が単一レジスタで返ります。

## 関連ページ

- 次章: [派生規則とフィールドの直接読み出し](/kernel/derived-rules.md)
- メモリ構造: [スライディング退避と 2 層ワーカーヒープ](/memory/sliding-eviction.md)

## 参考文献

1. Jean-Christophe Filliâtre, Sylvain Conchon. *Type-Safe Modular Hash-Consing*. ML 2006. https://usr.lmf.cnrs.fr/~jcf/publis/hash-consing2.pdf
2. Bruno Barras, Benjamin Werner. *Coq in Coq* / *The Coq Proof Assistant Reference Manual (Conversion Rules)*. https://coq.inria.fr/doc/
3. Leonardo de Moura et al. *Lean 4 Kernel `type_checker.cpp` (lazy delta reduction)*. https://github.com/leanprover/lean4/blob/master/src/kernel/type_checker.cpp
4. András Kovács. *elaboration-zoo* (Closure / NbE / Spine representation trade-offs). https://github.com/AndrasKovacs/elaboration-zoo
5. Nicholas Nethercote. *The Rust Performance Book — Inlining & Cold Paths*. https://nnethercote.github.io/perf-book/inlining.html
