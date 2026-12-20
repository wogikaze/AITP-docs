---
title: 8B パック式表現と SoA メタデータ
description: 全 AST ノードを 64-bit ワードに収めるタグ設計、WideStore 退避、4 バイト AtomicU32 の 20-bit loose-bvar ビットマスクと遅延計算。
---

# 8B パック式表現と SoA メタデータ

`mathlib` には **1.13 億個**の式ノードが存在します。一般的な Rust の `enum Expr`（24〜32 バイト）で保持すると、式配列だけで **2.7〜3.6 GiB** を消費し、ポインタ追跡のたびにキャッシュミスが発生します。

AITP は [src/arena/packed.rs](https://github.com/wogikaze/AITP/blob/main/src/arena/packed.rs) と [src/arena/interner.rs](https://github.com/wogikaze/AITP/blob/main/src/arena/interner.rs) で **8 バイト（`u64`）パック式表現** と **SoA (Structure of Arrays) 遅延メタデータ** を採用し、1.13 億ノードの式表現を **8 B/node** に圧縮しています。

## 1. 64-bit ワードへのビットパッキング (`packed.rs`)

Lean エクスポートの式ノードのうち 90% 以上は 2 子ノードを持つ `App`・`Lam`・`Pi` です。それぞれの `ExprId`（1 始まりの `u32`）は実環境で $2^{31}$ 未満に収まるため、上位 2 bit のタグ＋31 bit × 2 の **計 64 bit** にぴったり収まります。

| bits `63..62` | 種別 | 残りビット配置 |
|---|---|---|
| `00` | `App(f, a)` | `f`: bits `61..31` (31 bit)、`a`: bits `30..0` (31 bit) |
| `01` | `Lam(ty, body)` | `ty`: bits `61..31`、`body`: bits `30..0` |
| `10` | `Pi(ty, body)` | `ty`: bits `61..31`、`body`: bits `30..0` |
| `11` | その他 9 種 | 種別タグ: bits `61..58` (4 bit)、ペイロード: bits `57..0` (58 bit) |

`Const(Name, Levels)` は `Name`（26 bit = 最大 6,710 万個）＋ `Levels`（32 bit）= **58 bit** となり、これも 1 ワードに収まります。1 ワードに収まらない `Let(ty, val, body)` や `Proj(type_name, idx, struct)` だけを外付けの lock-free な `WideStore` に退避し、58 bit ペイロードにそのインデックスを格納します。

```rust
const ID_BITS: u32 = 31;
const ID_MASK: u64 = (1 << ID_BITS) - 1;
const KIND_SHIFT: u32 = 58;
const PAYLOAD: u64 = (1 << KIND_SHIFT) - 1;
const OTHER: u64 = 3 << 62;
const NAME_BITS: u32 = KIND_SHIFT - 32; // 26 bits

#[inline(always)]
pub(crate) fn pack(node: Node) -> Option<u64> {
    match node {
        Node::App(a, b) => pair(0, a, b),
        Node::Lam(a, b) => pair(1, a, b),
        Node::Pi(a, b) => pair(2, a, b),
        Node::Const(n, ls) if u64::from(n.raw()) >> NAME_BITS == 0 => {
            Some(other(CONST, u64::from(n.raw()) << 32 | u64::from(ls.raw())))
        }
        Node::Bvar(i) if i as u64 <= PAYLOAD => Some(other(BVAR, i as u64)),
        Node::Nat(n) if n.raw() <= PAYLOAD => Some(other(NAT, n.raw())),
        Node::String(s) => Some(other(STRING, u64::from(s.raw()))),
        Node::ByteArray(b) => Some(other(BYTE_ARRAY, u64::from(b.raw()))),
        Node::Sort(u) => Some(other(SORT, u64::from(u.raw()))),
        _ => None, // Let, Proj, 大 ID は WideStore へ
    }
}
```

### アンパック無しでの高速パターンマッチ

型検査器や Compaction のホットループでは、`Node` enum を構築せず `u64` ワードの上位 2 bit を直接判定できます。

```rust
#[inline(always)]
pub(crate) fn as_app(word: u64) -> Option<(ExprId, ExprId)> {
    (word >> 62 == 0).then(|| (id(word >> ID_BITS & ID_MASK), id(word & ID_MASK)))
}

#[inline(always)]
pub(crate) fn unpack(word: u64, wide: &WideStore) -> Node {
    match word >> 62 {
        0 => Node::App(id(word >> ID_BITS & ID_MASK), id(word & ID_MASK)),
        1 => Node::Lam(id(word >> ID_BITS & ID_MASK), id(word & ID_MASK)),
        2 => Node::Pi(id(word >> ID_BITS & ID_MASK), id(word & ID_MASK)),
        _ => unpack_other(word, wide),
    }
}
```

### Lock-free バケット配列 `WideStore`

`Let` や `Proj` は全ノードの数 % 未満ですが、並列ロード中に複数スレッドから同時に追加されます。`WideStore` は指数的にサイズが増える 40 個の固定バケット（`256 << b` 要素）を `[AtomicPtr<(Node, u32)>; 40]` で持ち、一度確保した要素を一切移動しないため、**読み取り側はロックもアトミックも無しに O(1) でアクセス**できます。

## 2. SoA レイアウトと 4 バイト遅延メタデータ (`Arena::metas`)

ノード本体（`u64`）とメタデータ（`AtomicU32`）を AoS（12〜16 バイト構造体）ではなく **SoA（別配列）** に分離しています。

- **キャッシュ効率**: 構造比較や子ノード展開だけを行う処理では `nodes` 配列だけを読めばよく、キャッシュライン 64 B あたり **8 ノード** が入ります。
- **独立したページ退避**: `metas` はノードから再計算可能であるため、無名メモリ（`MAP_PRIVATE | MAP_ANONYMOUS`）に置き、`MADV_DONTNEED` でゼロクリア解放してもディスク書き込みコストが一切かかりません。

### 32-bit メタデータのビット配置

```text
bit  31     : UNIV_PARAM_BIT    (宇宙パラメータ Level::Param を含むか)
bit  30     : META_READY_BIT    (1 = 計算済み, 0 = 未計算・遅延計算トリガ)
bit  29     : HAS_LOCAL_BIT     (Node::Local を含むか)
bits 28..22 : loose_bvar_range  (7 bit: min(max_bvar + 1, 127); 0 なら閉項!)
bit  21     : IS_BVAR_BIT       (ノード自身が Bvar か)
bit  20     : BVAR_MASK_OVERFLOW (bvar >= 20 が存在するか)
bits 19..0  : bvar_mask         (自由 de Bruijn 変数 0..20 の厳密ビットマスク)
```

この設計の核心は **bits `0..20` の 20-bit 厳密 `bvar_mask`** です。

1. `bvar_range == 0` なら式は完全に閉じており、環境 `Env` に関わらず同一値として共有（Tier-0 配置）できます。
2. バインダ `Lam` / `Pi` の本体が変数 `0` を参照するか（`(meta & 1) != 0`）を **1 命令で O(1) 判定**できます。参照しない束縛変数には環境へ `PLACEHOLDER` を積むことで、不要な引数評価と環境分岐を完全に消滅させます（詳しくは [ハッシュコンシング検査器 `hc`](/kernel/hc-engine.md)）。
3. バインダを 1 段くぐったときのメタデータ更新もビットシフトだけで O(1) 計算できます。

```rust
#[inline(always)]
fn under_binder_meta(m: u32) -> u32 {
    let bv_in = (m >> BVAR_SHIFT) & BVAR_FIELD_MASK;
    let bv = if bv_in == 0 {
        0
    } else if bv_in == BVAR_SAT {
        BVAR_SAT
    } else {
        bv_in - 1
    };
    let mask = if bv == 0 {
        0
    } else {
        let mask_in = m & BVAR_MASK_ALL;
        // bit 0（束縛された変数）を右シフトで落とし、overflow bit 20 を維持
        (mask_in >> 1) | (mask_in & BVAR_MASK_OVERFLOW)
    };
    mask | (bv << BVAR_SHIFT) | (m & (HAS_LOCAL_BIT | UNIV_PARAM_BIT)) | META_READY_BIT
}
```

## 3. フラットポインタによる境界チェック・チャンク間接参照の排除

凍結後のベース `Arena` は連続した単一スラブ（`BulkSlab`）上に配置されます。ワーカーのオーバーレイ `Arena` に `base_flat: *const u64`・`base_meta_flat: *const AtomicU32`・`base_flat_len: usize` をキャッシュしておくことで、**全参照の 99% 以上を占めるベース参照が 1 回の比較＋1 回のポインタ加算**で完結します。

```rust
#[inline(always)]
pub(crate) fn meta_of(&self, id: ExprId) -> u32 {
    let index = id.index();
    if index < self.base_flat_len {
        let m = unsafe { (*self.base_meta_flat.add(index)).load(Ordering::Relaxed) };
        if (m & META_READY_BIT) != 0 {
            return m;
        }
    }
    self.meta_of_cold(id) // 未計算時・オーバーレイ時のみ #[cold] 経路へ
}
```

さらに未計算（`META_READY_BIT == 0`）の遅延計算やオーバーレイアクセスは `#[cold]` な `meta_of_cold` に分離されているため、ホットパスのインライン展開がコンパクトに保たれ、レジスタスピルを抑えます。

## 関連ページ

- 次章: [Compaction と Rank ビットベクタ](/memory/compaction-rank.md)
- `bvar_mask` の活用: [ハッシュコンシング検査器 `hc`](/kernel/hc-engine.md)

## 参考文献

1. Mike Acton. *Data-Oriented Design and C++*. CppCon 2014. https://www.youtube.com/watch?v=rX0ItVEVjHc
2. Richard Fabian. *Data-Oriented Design: Software Engineering for Limited Resources and Short Schedules*. 2018. https://www.dataorienteddesign.com/dodbook/
3. Ulrich Drepper. *What Every Programmer Should Know About Memory*. Red Hat, 2007. https://people.freebsd.org/~lstewart/articles/cpumemory.pdf
4. Rustonomicon — Data Layout & Pointer Aliasing. https://doc.rust-lang.org/nomicon/data.html
5. Leonardo de Moura et al. *The Lean 4 Kernel Expression Representation (`Expr`)*. https://github.com/leanprover/lean4/blob/master/src/kernel/expr.h
