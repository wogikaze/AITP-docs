---
title: 派生規則とフィールドの直接読み出し
description: よく展開される定義の本体を決定木にコンパイルする派生規則 (derive.rs) と、構造体の 1 フィールドだけを読む射影。仕組みと健全性の条件。
---

# 派生規則とフィールドの直接読み出し

型検査では、同じ定義が引数だけを変えて何万回も展開されます。そのたびに本体を環境のもとで評価し、リカーサを簡約し、途中の値をヒープに作ります。しかし、途中の値の多くは次の簡約ですぐ捨てられます。

v0.1.0 では、この無駄を 2 つの方法で減らしています。

- **派生規則**（[src/kernel/hc/derive.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/kernel/hc/derive.rs)）: よく使う定義の「展開から簡約まで」を一度だけ記号的に行い、結果をコンパイルしておく。[hyperlean](https://github.com/seanyang0813/hyperlean) の derived rules に着想を得た。
- **フィールドの直接読み出し**（[src/kernel/hc/reduce.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/kernel/hc/reduce.rs)）: 構造体の 1 フィールドだけが要るとき、残りのフィールドを評価しない。

## 1. 派生規則の作り方

```mermaid
flowchart LR
  A["δ 展開<br/>(定数, 宇宙レベル) ごとに数える"] -->|"33 回目"| B["仮引数に新しいローカルを入れて<br/>本体を WHNF まで評価"]
  B --> C{"ローカルを major に持つ<br/>リカーサで止まったか"}
  C -->|"はい"| D["コンストラクタごとに分岐し<br/>それぞれ評価し直す"]
  D --> C
  C -->|"いいえ"| E["結果を値の組み立て手順<br/>(レジスタプログラム) に変換"]
```

たとえば `Bool` で場合分けする定義なら、「第 1 引数が `true` なら第 2 引数、`false` なら第 3 引数」という 2 本の枝を持つ決定木になります。以後の展開では、本体を評価せずに木をたどり、葉の手順を実行して結果の値を直接作ります。

```rust
enum DeriveNode {
    /// 命令列を実行し、レジスタ `out` を返す
    Leaf { ops_start: u32, ops_len: u16, out: u8 },
    /// `slot` 番の値のコンストラクタで分岐する
    Split { slot: u16, branch_start: u32, branch_len: u16 },
}
```

規則が膨らまないように、大きさには上限があります。

| 項目 | 上限 |
|---|---:|
| 規則を作り始める展開回数 | 32 回を超えたとき |
| 仮引数の数 | 16 |
| 分岐の深さ | 4 |
| 決定木の節 | 64 |
| 1 つの葉の命令数 | 256 |
| コンパイルに使うステップ | 32,768 |
| 規則の数（ワーカーごと） | 4,096 |

規則を作れなかった定義は記録しておき、ヒープを全リセットするまで再挑戦しません。

## 2. 健全性の条件

派生規則は、通常の展開と簡約で得られる値を先に計算しておくだけで、新しい等式を加えるものではありません。ただし、記号的に評価するときの前提を間違えると、偽の等式が生まれます。

### 仮引数の型は「何も推論できない型」にする

仮引数として入れるローカルにも型が必要です。最初の実装では、ここに `Prop` を与えていました。すると型 `α` の項が「命題の証明」に見えてしまい、**証明無関係性によって、どの 2 つの項も等しい**と判定されます。

その結果、本来は止まるはずのキャスト `castBy` に「`true` に簡約する」規則ができていました。今は、ローカルの型を「型が数値リテラルであるローカル」という、何も推論できないものにしています。

```rust
// Parameters have an opaque type of which nothing can be inferred: it is
// a local whose own type is a literal. A real type here (`Prop`, say)
// makes terms proofs that are none, and equal by proof irrelevance.
let not_a_sort = self.h_v(Val::Nat(NatLit::from_u64(0)));
let dummy_ty = self.h_local(not_a_sort);
```

`tests/derived_rules/` には、`castBy` をしきい値まで展開させた直後に偽の等式を示そうとするファイルと、正しい等式だけのファイルがあります。

### 展開順序を壊さない

- **ネイティブな `Nat` 演算**（`Nat.add` など）と、その補助定義には規則を作りません。1 ずつ数える定義なので、規則があると投機の予算が尽きる前にはるか先まで数えてしまいます。
- **等価判定の途中では、リカーサの適用に行き着く規則を使いません。** 高さの順に展開するという[遅延 δ 簡約](/kernel/lazy-delta-defeq.md)の前提が崩れるためです。
- 規則を作っている間は、別の規則を使ったり作ったりしません。

## 3. 構造体の 1 フィールドだけを読む

型クラスのインスタンスは、多数のフィールドを持つ構造体です。`x.toMul` のような射影で必要なのは 1 つだけですが、`x` を WHNF にすると、残りのフィールドの値やクロージャも作られます。

`h_read_field` は、`x` を展開した先がコンストラクタの適用なら、**求めるフィールドの引数だけを、元の式と環境の組として取り出します**。

- 射影が重なった `x.a.b.c` では、内側のフィールドも値にせず式のまま渡します。
- 定義の本体が `let` で始まるときは、`let` を飛ばして中を見ます。環境に入れるのは、フィールドが実際に読む `let` だけです。どれを読むかは[自由変数マスク](/memory/packed-arena.md)で判定し、マスクがあふれている式は「すべて読む」とみなします。

取り出す式は、通常の簡約がたどり着くコンストラクタ引数と同じものです。コンストラクタの引数がそろっていない場合や、ネイティブ演算の場合は、通常の経路に戻ります。

## 関連ページ

- 前章: [ハッシュコンシング検査器 `hc` の設計](/kernel/hc-engine.md)
- 次章: [遅延 δ 簡約・投機的等価判定・Nat 展開順](/kernel/lazy-delta-defeq.md)

## 参考文献

1. Hyperlean (derived rules for hot definitions). https://github.com/seanyang0813/hyperlean
2. Luc Maranget. *Compiling Pattern Matching to Good Decision Trees*. ML Workshop, 2008. http://moscova.inria.fr/~maranget/papers/ml05e-maranget.pdf
3. Benjamin Grégoire, Xavier Leroy. *A Compiled Implementation of Strong Reduction*. ICFP 2002. https://xavierleroy.org/publi/strong-reduction.pdf
