---
title: Copying-GC 評価器 fast_eval と健全性検証
description: 閉じた Decidable.decide・数値・文字列・ByteArray 計算を高速評価する専用 Copying-GC クロージャマシンと、悪意ある環境定義を防ぐ記号的帰納検証。
---

# Copying-GC 評価器 `fast_eval` と健全性検証

`grind`・`decide`・`bv_decide`・`perf/gf3-matrix-product` のような反射証明（proof by reflection）では、カーネルが数百万〜数千万ステップにわたって閉じた `Bool` や `Nat` の計算を実行します。

汎用ハッシュコンシング検査器 `hc` はすべての途中項をハッシュコンシング・型付け可能に保持するため、純粋計算の 1 ステップあたりコストが重く、数千万ステップではヒープが溢れます。AITP は [src/kernel/fast_eval.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/kernel/fast_eval.rs) に **専用フラット IR コンパイラ＋2 空間 Copying-GC 評価器 `fast_eval`** を搭載し、健全性を保ったまま桁違いの速度で反射証明を評価します。

## 1. いつ `fast_eval` にハンドオフするか

`hc` はすべての計算をいきなり `fast_eval` に投げるのではなく、**小〜中規模の計算は `hc` のまま（最大 `BOUNDED_EVAL = 3072` / `OBSERVE_WHNF_BUDGET = 12_288` ステップ）処理してメモ共有を活かし、予算を超えた重い閉じた `Bool` / `Nat` 計算だけ `fast_eval` へハンドオフ**します。

また、`fast_eval` は **安全弁付きの部分評価器** です：
- Lean 4 カーネルの正規簡約規則（β・定義 δ・リカーサ ι・ζ・構造体射影・商簡約・検証済みネイティブ `Nat` 演算）のみを適用し、定理 (`thm`) は決して展開しない。
- stuck 項・消去済み証明の強制評価・ステップ上限到達時は `None` を返し、`hc` へ安全にフォールバックします。

## 2. 32-bit タグ付きハンドル `H(u32)` とアンボクシング

`fast_eval` のすべての値は **4 バイトのタグ付きハンドル `H(u32)`** です。頻出する小さな自然数（$0 \le n < 2^{30}$）・`Bool.true`・`Bool.false`・消去済み証明 `ERASED` を **ヒープ確保ゼロの即値** としてエンコードします。

```rust
/// Bit 31 == 0:             Copying-GC ヒープ配列のインデックス
/// Bit 31 == 1, Bit 30 == 0: アンボックス小自然数 Nat (0 .. 2^30)
/// Bit 31 == 1, Bit 30 == 1: 特殊即値 (ERASED, BOOL_TRUE, BOOL_FALSE, Local 等)
const H_IMM_BIT: u32 = 0x8000_0000;
const H_SPECIAL_MASK: u32 = 0xC000_0000;
const SMALL_NAT_LIMIT: u32 = 1 << 30;

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
struct H(u32);

impl H {
    const ERASED: H = H(0xFFFF_FFFF);
    const BOOL_TRUE: H = H(0xFFFF_FFFE);
    const BOOL_FALSE: H = H(0xFFFF_FFFD);

    #[inline(always)]
    const fn small_nat(n: u32) -> Self {
        H(H_IMM_BIT | n)
    }

    #[inline(always)]
    const fn as_small_nat(self) -> Option<u32> {
        if (self.0 & H_SPECIAL_MASK) == H_IMM_BIT {
            Some(self.0 & !H_IMM_BIT)
        } else {
            None
        }
    }
}
```

さらにコンパイル時の静的解析により、**型引数や `Prop` 証明引数は `H::ERASED` に消去**して評価をスキップします（万が一実行時に消去済み値が強制された場合は即座に `None` でベイルアウトするため健全性は常に保証されます）。

## 3. 2 空間 Cheney Copying-GC（定数 RSS で数千万ステップ）

`fast_eval` のヒープは半空間あたり `GC_NODE_LIMIT = 100_000` ノード（約 1.6 MiB ノード + 約 0.8 MiB 引数 = **約 2.4 MiB**）の **厳密な 2 空間 Copying-GC（Cheney アルゴリズム）** を持ちます。

```mermaid
flowchart LR
  R["ルート集合<br/>評価スタック + 現在環境 + フレーム"] --> T["To-Space (新半空間)<br/>生存ノードのみ連続コピー<br/>フォワーディングポインタ書換"]
  F["From-Space (100K到達)<br/>99%の一時ゴミを一括破棄"] -. 生存分のみ .-> T
```

- 評価中のゴミ（中間リスト、行列要素、一時クロージャ）は 100K ノードごとに回収されます。生存ノードが少ない計算なら、何ステップ走ってもヒープは 2 半空間で約 5 MiB のままです。評価器はワーカーごとに 1 つあるので、上限を 200K から半分にしました。`reachability` の命令数は 2% 増えますが、RSS は 11 MiB 減ります。
- 小規模な純粋関数適用にはキャッシュを併用し、`perf/gf3-matrix-product` や `perf/magma-list-pair-n21`（Arena の公開値で **0.11 s / 9.5 MiB**。受理した中で次に速いチェッカーは 0.21 s / 46.2 MiB）のような計算集約テストも短時間で終わります。
- 自由変数を含む `Bool` / `Nat` の反証は、IR が 16K ノードを超えたら打ち切ります。`init` と `std` では、打ち切り前の上限 200K まで必ずコンパイルして一度も反証できていませんでした。この変更で `init` の命令数が 19.0 G から 16.7 G に減りました。

## 4. 悪意ある環境定義に対する健全性検証（`bad-prelude` 対策）

独立カーネルの最大の落とし穴は、**「`Nat.add` や `ByteArray.size` という名前が付いているだけで、実際の定義がデタラメ（あるいは `False` を導ける悪意ある定義）であるエクスポート」** に対して組み込みショートカットを盲目的に発火させてしまう誤受理バグです（Lean Kernel Arena の `bad-prelude/` テスト群）。

AITP は名前だけでは一切ショートカットを有効化しません。[src/kernel/literal.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/kernel/literal.rs) と [src/kernel/hc/mod.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/kernel/hc/mod.rs) で、**環境内の実際の定義に対して記号的構造帰納法を実行し、標準的な再帰方程式と定義的に等価であることをカーネル自身で証明できた定数だけ**に検証済みビットを立てます。

```rust
pub(super) const VERIFIED_BYTE_ARRAY_SIZE: u32 = 1u32 << 16;
pub(super) const VERIFIED_BYTE_ARRAY_GET_AS_NAT: u32 = 1u32 << 17;
pub(super) const VERIFIED_UINT8_OF_NAT: u32 = 1u32 << 18;
```

### 記号検証の例（`Nat` 演算および `ByteArray` / `UInt8`）

1. **`Nat` 型シグネチャ検証 (`check_nat_signature`)**:
   - `Nat : Sort 1`、パラメータ 0、インデックス 0、`Nat.rec` の規則が `Nat.zero`（0 引数）と `Nat.succ`（1 引数）の 2 つであることを確認。
2. **`Nat.add` 等の 2 項演算検証**:
   - フレッシュな記号ローカル変数 `x, y : Nat` に対し、`Nat.add x 0 ≡ x` および `Nat.add x (Nat.succ y) ≡ Nat.succ (Nat.add x y)` をカーネルの定義的等価判定で確認して初めてネイティブ演算ビットを立てる。
3. **Lean 4.38 `ByteArray` / `UInt8` 検証**:
   - `ByteArray.size (ByteArray.mk (Array.mk l)) ≡ List.length l` などの公理的等式を記号変数上で検証。
   - さらに `fast_eval` の文字列・`ByteArray` コンパイル時にも、`String.ofList`・`Char.ofNat`・`UInt8.ofNat`・`Array.mk` 等の構成定数が環境に存在し検証済みであることを確認してからショートカットを使います。
   - 敵対的単体テスト `hostile_builtin_defs_do_not_verify` により、偽の `Nat.add` や偽の `ByteArray.size` を与えても検証ビットが立たないことを CI で常時保証しています。

## 5. v0.1.0 までに塞いだ誤受理の穴

初版の公開後、他のチェッカーとの突き合わせや敵対的な入力の作成で見つかった問題を直しました。それぞれ、不正な入力と、よく似た正しい入力を `tests/soundness/` などに回帰テストとして残しています。

| 問題 | 対策 |
|---|---|
| `fast_eval` の値は型や宇宙レベルを省いているため、**同じハンドルでも同じ項とは限らない** | 省いた情報がないと確かめられた値だけを「同じ項」とみなす（`identifies_term`） |
| 文字列リテラルが、`String` の構成が標準と違う環境でも型付けされる | リテラルに型を与える前に、コンストラクタの形を検証する |
| 入れ子帰納型が、宇宙の異なるコンテナを通して受理される | コンテナが帰納型ブロックと同じ宇宙にあることを要求する |
| 宣言されていない宇宙パラメータが、一部の位置で見逃される | すべての位置で拒否する |
| 派生規則の仮引数の型を `Prop` と置いていたため、無関係な項が証明無関係性で等しくなる | [型を推論できない不透明な型を与える](/kernel/derived-rules.md) |

計算量や深さの上限に達したときは、受理も拒否もせず「判定保留」（終了コード 2）を返します。宇宙レベルの比較でも、上限を超えた場合は同じ扱いです。

仕様の境界事例は `tests/spec-diff/` の Lean ファイル 40 本から書き出し、公式カーネルおよび Lean4Lean と判定を突き合わせています。

## 関連ページ

- 前章: [遅延 δ 簡約・投機的等価判定・Nat 展開順](/kernel/lazy-delta-defeq.md)
- 次章: [並列スケジューラと順序独立保証](/kernel/parallel-scheduler.md)

## 参考文献

1. C. J. Cheney. *A Nonrecursive List Compacting Algorithm*. CACM 13(11), pp. 677–678, 1970. https://dl.acm.org/doi/10.1145/362790.362798
2. Xavier Leroy. *The ZINC Experiment: An Economical Implementation of the ML Language*. INRIA Technical Report 117, 1990. https://inria.hal.science/inria-00070049
3. Pierre Crégut. *Strongly Reducing Variants of the Krivine Abstract Machine*. Higher-Order and Symbolic Computation, 2007.
4. Lean 4 PR #16917 — ByteArray literals in the Lean 4 kernel. https://github.com/leanprover/lean4/pull/16917
5. Lean Kernel Arena `bad-prelude/` tests (soundness against hostile prelude definitions). https://github.com/leanprover/lean-kernel-arena/tree/master/tests/bad-prelude
