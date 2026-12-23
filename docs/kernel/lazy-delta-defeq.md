---
title: 遅延 δ 簡約・投機的等価判定・Nat 展開順
description: 証明無関係性の優先適用、予算付き適応的投機比較 (h_speculate)、安価な引数の早期反証、そして con-leche の 4.7 GB 暴走を 504 MiB に封じた Nat 展開順の修正。
---

# 遅延 δ 簡約・投機的等価判定・Nat 展開順

型検査の命令数と最悪ケース計算量を決定づけるのは、`is_def_eq(a, b)` が **「展開せずに済む比較をどれだけ早く終わらせられるか」** と **「どちらの項をどの順に展開するか」** です。

同じ定理を検証しても、展開順序の選び方 1 つで計算量が $O(n)$ から $O(2^n)$ や $O(2^{32})$ へ爆発することがあります。本章では [src/kernel/hc/eq.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/kernel/hc/eq.rs) と [src/kernel/hc/reduce.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/kernel/hc/reduce.rs) に実装された等価判定戦略を詳説します。

## 1. 証明無関係性 (Proof Irrelevance) と構造体・単一要素型 η

Lean 4 の型理論では、命題 `P : Prop` の 2 つの証明 `p1, p2 : P` は中身がどれほど巨大でも定義的に等価（`p1 ≡ p2`）です。

AITP は `a`・`b` を WHNF 展開する前に、次の安価なチェックを優先します：

1. **同一性短絡**: `a == b` → 即 `true`（1 命令）
2. **証明無関係性 (`is_proof`)**: 型が `Prop` であることが分かれば、証明項を一切展開せず型の等価性だけで即 `true`（`perf/irrelevance-before-evaluation` を 20 ms で通過）
3. **定数の事前分類 (`FastConst::proof_class`)**: ロード凍結時に各定数が「常に証明を返す」「絶対に証明を返さない」かを静的分類し、不要な型推論 `h_infer` すら省略
4. **Lean 4.38 拡張 η 規則**: 関数 η・構造体 η・単一要素型 η（引数が 0 個または証明のみの単一コンストラクタ帰納型）を、`renovation/` 仕様に完全準拠して処理

## 2. 適応的予算付き投機比較 (`h_speculate`)

同じ定数頭部の適用 `f a₁ ... aₙ ≟ f b₁ ... bₙ` に出会ったとき、2 つの選択肢があります：

- **方針 A（合同性優先）**: `f` を展開せず引数同士 `aᵢ ≟ bᵢ` を比較する。`perf/args-before-unfold-tree` ではこれが $\Theta(n)$、先に `f` を展開すると指数爆発します。
- **方針 B（δ 展開優先）**: `f` が引数を捨てる関数（例 `const x y := x`）のとき、使われない引数 `a₂ ≟ b₂` を真面目に比較すると巨大計算にハマります（`perf/discarded-argument-chain`）。

AITP はこの二律背反を **適応的予算付きダブテイル（dovetailing）投機** で解決しています。

```rust
/// 適応的合同性投機の初期予算と上限
pub(super) const SPECULATION_MIN: u64 = 2048;
const SPECULATION_MAX: u64 = 1 << 24;
const PROJ_SPECULATION: u64 = 128;
```

1. まず小さな予算（初期 `2048` ステップ）の範囲で引数比較を投機実行（`h_speculate`）します。
2. 予算内に一致すれば δ 展開を丸ごと回避して即 `true`。
3. 予算超過で中断された場合は **中間結果をメモ化せず破棄** し、`f` を δ 展開する通常経路へ戻ります。
4. 続けて投機する余力がないときも、最初の 128 ステップ（`PROBE_SPECULATION`）だけは引数を比べます。`(x + a) % 2^64 = (y + b) % 2^64` のような式は、引数なら数ステップで一致しますが、`Nat.mod` を展開すると $2^{64}$ まで数えかねないためです。
5. 逆に深い木構造（`args-before-unfold-tree`）では、進捗に応じて予算を段階的に上限 `SPECULATION_MAX` まで拡張し、無駄な仕事量を $O(\text{unfold\_work})$ に抑えつつ木全体を $\Theta(n)$ で処理します。

### 投機中のビッグ整数爆発ガード

投機実行中に巨大シフト `Nat.shiftLeft 1 (2^30)` や巨大累乗 `Nat.pow` を評価してしまうと、予算ステップは 1 ステップなのに CPU 時間とメモリを食い尽くしてしまいます。`h_nat_op` では投機フラグ `self.hc.speculating` を見て **4096 bit を超える演算を即座に予算切れ中断**します。

```rust
if self.hc.speculating {
    const SPEC_BIG_BITS: u64 = 4096;
    let too_big = (!x.is_inline() && x.bits() > SPEC_BIG_BITS)
        || (!y.is_inline() && y.bits() > SPEC_BIG_BITS)
        || (op == NatOp::Shl && !x.is_zero()
            && y.to_u64().is_none_or(|s| x.bits().saturating_add(s) > SPEC_BIG_BITS))
        || (op == NatOp::Pow && x.bits() > 1
            && y.to_u64().is_none_or(|e| e.saturating_mul(x.bits() - 1) > SPEC_BIG_BITS));
    if too_big {
        self.hc.steps = self.hc.budget;
        stop!();
    }
}
```

## 3. 安価な引数の優先反証と失敗メモ化

`f a₁ ... aₙ ≟ f b₁ ... bₙ` で不成立（`false`）になる場合、重い引数 `a₁ ≟ b₁` を比較する前に安価な引数（リテラル同士、異なるコンストラクタ頭部、開いた変数など）から比較すれば瞬時に反証できます（`perf/refute-cheap-first`・`perf/refute-cheap-last`）。

さらに、非展開の構文比較で引数が「安価に判定可能か」を分類し、コンストラクタ適用の比較では **先に安価なフィールド（特にタグ・リテラル・異なるコンストラクタ）を優先検査** します。

## 4. 実戦事例：`h_reduce_nat` の評価順で `con-leche` の 4.7 GB 暴走を撃破

Lean 4.38 への移行時、`con-leche` で **11.9 秒・4.7 GB RSS・スタックオーバーフロー** という致命的な障害が発生しました。原因は Lean の `Nat.mul x (2^32)` が 1 回展開された項：

```lean
Nat.add (Nat.rec 0 (fun _ acc => Nat.add acc x) (2^32 - 1)) x
```

ここで `x` は自由ローカル変数（数値リテラルではないためネイティブ簡約できない）でした。

従来の `h_reduce_nat(Nat.add a b)` は常に左引数 `a` から `h_number(a)` を試していたため、**`a` の中にある `2^32 - 1` 段の `Nat.rec` を延々と展開し続けてスタックと 4.7 GB のメモリを食い尽くした挙句、最後に右引数 `b = x` が数値でないことに気づいて失敗**していました。

修正はわずか 20 行（[src/kernel/hc/reduce.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/kernel/hc/reduce.rs#L995-L1034)）：

1. **O(1) キャッシュ短絡**: すでに WHNF キャッシュに非 `Nat` が入っている引数が片方でもあれば即 `None`。
2. **第 2 引数（`b`）優先評価**: `Nat.add` / `Nat.sub` / `Nat.mul` / `Nat.pow` は第 2 引数で構造再帰するため、左引数がアキュムレータになりやすい。両辺とも開項（または両辺とも閉項）かつ `a` が即値リテラルでない場合は **`b` を先に評価** する。

```rust
let is_non_nat = |w: V| -> bool {
    w != 0
        && !matches!(self.h_node(w), Nat(_))
        && !matches!(self.h_node(w), Const(k, _) if k == names.zero)
};
if is_non_nat(self.h_memo_wh(a)) || is_non_nat(self.h_memo_wh(b)) {
    return Ok(None);
}

let b_first = if self.h_top(a) == 0 && self.h_top(b) != 0 {
    true
} else if self.h_top(a) != 0 && self.h_top(b) == 0 {
    false
} else {
    !matches!(self.h_node(a), Nat(_))
        && matches!(op, NatOp::Add | NatOp::Sub | NatOp::Mul | NatOp::Pow)
};
```

この変更だけで `con-leche` は **クラッシュ（11.9 s / 4.7 GB）→ 1.67 s / 504 MiB** となり、v0.1.0 では 1.08 s / 289.4 MiB です。

## 5. 逆に「やってはいけなかった」最適化（リバート事例）

性能改善の過程では、直感的には速そうでも実際には逆効果だった変更も厳格にリバートしています。

- **`h_iota_ctor` の先行展開**: `casesOn` の major 引数を `h_whnf` する前にコンストラクタ判定を先行させたところ、`cedar` の `pe_datetime_toTime` で共有キャッシュの順序が崩れ、1.72 s / 443 MiB → **47.45 s / 7.75 GB** に悪化。即座にバイセクトしてリバートしました。
- **`h_core_inner` での `h_start()` 省略**: リカーサ以外の `App(Const(..))` でステップ計上を省くと、`h_speculate` の予算管理が `h_delta` ループを見落とし、投機暴走を引き起こしました。

**「ステップ予算・展開順序は等価判定の停止性と計算量を支える不変条件であり、変更時は必ず全大型コーパスで検証する」** というのが重要な設計知見です。

## 関連ページ

- 前章: [派生規則とフィールドの直接読み出し](/kernel/derived-rules.md)
- 次章: [Copying-GC 評価器 `fast_eval` と健全性検証](/kernel/fast-eval.md)

## 参考文献

1. Leonardo de Moura et al. *Lean 4 Kernel Lazy Delta Reduction (`type_checker.cpp`)*. https://github.com/leanprover/lean4/blob/master/src/kernel/type_checker.cpp
2. Mario Carneiro. *The Type Theory of Lean* (Master's Thesis, CMU, 2019). https://github.com/digama0/lean-type-theory/releases
3. Benjamin Grégoire, Xavier Leroy. *A Compiled Implementation of Strong Reduction*. ICFP 2002. https://xavierleroy.org/publi/strong-reduction.pdf
4. Lean 4 Issue #14977 & PR #16595 (Kernel logic renovation: eta rules, inductive flags, level comparison). https://github.com/leanprover/lean4/issues/14977
