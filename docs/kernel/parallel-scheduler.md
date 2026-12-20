---
title: 並列スケジューラと順序独立保証
description: ファイルサイズ連動スレッドスケーリング、宣言順序の可視性制約 (order)、遅延 SimpleInductive の並列プリチェック、エラー時のファイル順最小失敗保証。
---

# 並列スケジューラと順序独立保証

Lean 4 のエクスポートは、ある宣言 $d_k$ がそれより前の宣言 $d_0, \dots, d_{k-1}$ だけを参照できる DAG 構造になっています。型チェック自体は各宣言が読み取り専用の環境を参照するだけなので並列化できますが、単純な並列化には次の 3 つの課題があります。

1. **前方可視性の防止（健全性）**: 宣言 $d_k$ の検査中に、それより後ろの宣言 $d_m$（$m > k$）の定義・型・帰納型が見えてはならない。
2. **並列数に依存しない決定論的結果**: どのスレッド数で走らせても、受理／拒否の判定および報告される最初のエラー位置（ファイル順最小の失敗宣言）が一致しなければならない。
3. **キャッシュ局所性と退避窓の両立**: ランダムにタスクを配るとスライディング退避窓が全ファイルに広がって RSS が爆発し、かつ同一モジュールの補題群が別ワーカーへ散って Tier-0 キャッシュヒット率が落ちる。

AITP の [src/scheduler.rs](https://github.com/wogikaze/AITP/blob/main/src/scheduler.rs) と [src/kernel/mod.rs](https://github.com/wogikaze/AITP/blob/main/src/kernel/mod.rs) はこれらを両立する並列スケジューラを実装しています。

## 1. `FastConst::order` によるゼロコスト可視性制御

ロード完了後に凍結される `Seed` は、全定数の情報を 32 バイト構造体 `FastConst` の密配列 `Arc<[FastConst]>`（`Name::raw()` で直接添字アクセス）として全ワーカーで共有します。

```rust
pub(crate) struct FastConst {
    pub(crate) height: u32,
    pub(crate) order: u32,       // この定数が宣言されたファイル順番号
    pub(crate) ty: Option<ExprId>,
    pub(crate) value: Option<ExprId>,
    pub(crate) params: Params,
    pub(crate) flags: u8,
    pub(crate) native_op: Option<NatOp>,
    // ...
    pub(crate) proof_class: u8,
}
const _: () = assert!(std::mem::size_of::<FastConst>() <= 32);
```

各ワーカーが `order = k` の宣言を検査する際は、定数参照のたびに **`fc.order < current_order`**（1 命令の整数比較）を検査するだけです。これにより：

- ワーカーごとに環境ハッシュ表を複製する必要が一切ない（RSS 節約）
- 環境の途中スナップショットを作る必要もない
- どの順序で並列検査しても、宣言 $k$ が見る環境は逐次検査と 100% 厳密に一致する

## 2. 遅延インダクティブ検査 (`SimpleInductive`) の並列プリチェック

Lean の帰納型宣言は、型・コンストラクタ・リカーサ規則の導出と厳密な正性（strict positivity）チェックを含むため、逐次登録するとロードフェーズのボトルネックになります。

AITP は相互再帰や入れ子を持たない通常の帰納型（全帰納型の 95% 以上）をロード中に `RawSimpleInductive` として抽出し、フェーズ 3 で **読み取り専用の `telescope` / `mentions` メタデータを全スレッド並列でプリチェック (`precheck_simple_inductive_ro`)** してから、本体検査を `TaskKind::SimpleInductive` として並列チェックキューへ遅延投入します。

```rust
pub(crate) enum TaskKind {
    Constant {
        params: Params,
        ty: ExprId,
        value: Option<ExprId>,
        flags: u8,
    },
    LazyTheorem(Box<(Params, ExprId, LazyBlock)>),
    SimpleInductive(Box<inductive::SimpleInductive>),
}

pub struct Task {
    pub(crate) name: Name,
    pub(crate) order: u32,
    pub line: usize,
    pub(crate) kind: TaskKind,
}
const _: () = assert!(std::mem::size_of::<Task>() == 32);
```

## 3. ファイル順チャンク割り当てと局所性・退避の両立

並列チェックではタスクを **ファイル順の連続小バッチ** として動的割り当て（atomic counter による work-stealing）します。

```mermaid
flowchart LR
  Q["Task 配列 (ファイル順)<br/>[0..64] [64..128] [128..192] ..."] --> W0["Worker 0<br/>連続する同一モジュールの補題群を処理<br/>→ Tier-0 高ヒット"]
  Q --> W1["Worker 1<br/>近接する式範囲を処理<br/>→ スライディング退避窓が狭い"]
  Q --> W7["Worker 7"]
```

- **高いキャッシュ局所性**: ファイル順は Lean のモジュール順・名前空間順と強く相関するため、連続バッチを受け取ったワーカーは同じデータ型や型クラスインスタンスを Tier-0 ヒープに温めたまま連続処理できます。
- **狭いアクティブ RSS 窓**: 全ワーカーが近いオフセットを並走するため、完了済みプレフィックスとワーカー間のギャップが次々と `MADV_DONTNEED` で解放され、`mathlib` でも証明領域の常駐 RAM が数十 MiB 程度に抑えられます。
- **ロードバランス**: 終盤の重い宣言（例：大規模 `grind` 定理）だけが残っても、小さなバッチ単位で動的取得するため全コアが最後まで効率よく稼働します。

## 4. 順序独立なエラー報告と早期停止

並列実行中にワーカー $A$ が `order = 5000` の宣言でエラーを見つけたとしても、別のワーカー $B$ がまだ検査中の `order = 4200` に本当の最初のエラーがあるかもしれません。

AITP は共有の `AtomicUsize`（`earliest_fail_order`、初期値 `usize::MAX`）を持ちます：

1. いずれかのワーカーが宣言 `order` で失敗したら、`earliest_fail_order.fetch_min(order, Ordering::AcqRel)` を更新してエラー詳細を保存します。
2. 各ワーカーは次のタスクを取り出す前に `task.order >= earliest_fail_order.load(Ordering::Acquire)` を確認し、**より後ろの宣言は即座に打ち切り（早期停止）**、より前の未処理宣言だけを検査し終えて終了します。

これにより、**不正入力の高速拒否（early abort）** と **スレッド数に依らないファイル順最小エラーの決定論的保証** を両立しています。

## 関連ページ

- 前章: [Copying-GC 評価器 `fast_eval` と健全性検証](/kernel/fast-eval.md)
- 次章: [セルフホスト PGO・非 PIE 静的リンク・計測](/build/pgo-static-link.md)

## 参考文献

1. Robert D. Blumofe, Charles E. Leiserson. *Scheduling Multithreaded Computations by Work Stealing*. JACM 46(5), pp. 720–748, 1999. https://dl.acm.org/doi/10.1145/324133.324234
2. `std::thread::scope` — Rust Standard Library Scoped Threads. https://doc.rust-lang.org/std/thread/fn.scope.html
3. Gruszka & Pestka parallel namespace-grouped checking design. https://github.com/jasisz/gruszka
4. C++ / Rust Memory Ordering (`Acquire`/`Release`/`Relaxed`) — Mara Bos, *Rust Atomics and Locks*. O'Reilly, 2023. https://marabos.nl/atomics/
