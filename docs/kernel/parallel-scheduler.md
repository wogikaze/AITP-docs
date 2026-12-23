---
title: 並列スケジューラと順序独立保証
description: ファイルサイズ連動スレッドスケーリング、宣言順序の可視性制約 (order)、遅延 SimpleInductive の並列プリチェック、エラー時のファイル順最小失敗保証。
---

# 並列スケジューラと順序独立保証

Lean 4 のエクスポートは、ある宣言 $d_k$ がそれより前の宣言 $d_0, \dots, d_{k-1}$ だけを参照できる DAG 構造になっています。型チェック自体は各宣言が読み取り専用の環境を参照するだけなので並列化できますが、単純な並列化には次の 3 つの課題があります。

1. **前方可視性の防止（健全性）**: 宣言 $d_k$ の検査中に、それより後ろの宣言 $d_m$（$m > k$）の定義・型・帰納型が見えてはならない。
2. **並列数に依存しない決定論的結果**: どのスレッド数で走らせても、受理／拒否の判定および報告される最初のエラー位置（ファイル順最小の失敗宣言）が一致しなければならない。
3. **キャッシュ局所性と退避窓の両立**: ランダムにタスクを配るとスライディング退避窓が全ファイルに広がって RSS が爆発し、かつ同一モジュールの補題群が別ワーカーへ散って Tier-0 キャッシュヒット率が落ちる。

AITP の [src/scheduler.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/scheduler.rs) と [src/kernel/mod.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/kernel/mod.rs) はこれらを両立する並列スケジューラを実装しています。

## 1. `FastConst::order` によるゼロコスト可視性制御

ロード完了後に凍結される `Seed` は、全定数の情報を 32 バイト構造体 `FastConst` の密配列 `Arc<[FastConst]>`（`Name::raw()` で直接添字アクセス）として全ワーカーで共有します。

```rust
pub(super) struct FastConst {
    pub height: u32,
    pub order: u32,       // この定数が宣言されたファイル順番号
    pub ty: Option<ExprId>,
    pub value: Option<ExprId>,
    pub params: Params,
    pub flags: u8,
    pub native_op: Option<natural::NatOp>,
    // ... 射影・場合分けのラッパーかどうかなど
    pub proof_class: u8,
}
const _: () = assert!(std::mem::size_of::<FastConst>() <= 32);
```

各ワーカーが `order = k` の宣言を検査する際は、定数参照のたびに **`fc.order < limit`**（`limit` は検査中の宣言の `order`）（1 命令の整数比較）を検査するだけです。これにより：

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

## 3. ファイル順の連続区間と作業の横取り

並列チェックではタスクを **ファイル順の連続区間（run）** として動的に割り当てます。

```mermaid
flowchart LR
  Q["Task 配列 (ファイル順)<br/>連続区間に切って先頭から渡す"] --> W0["Worker 0<br/>連続する同一モジュールの補題群を処理<br/>→ Tier-0 高ヒット"]
  Q --> W1["Worker 1<br/>近接する式範囲を処理<br/>→ スライディング退避窓が狭い"]
  Q --> W7["Worker 7"]
  W7 -. "配り終えたら最長区間の後半を横取り" .-> W0
```

離れた区間へ移るたびに、直前のワーカーがキャッシュしていた仕事をやり直すことになります。そこで v0.1.0 では区間を長くしました。

| 宣言数 | 1 区間の長さ |
|---|---|
| 10,000 未満 | 1 ワーカーの取り分の 1/24（16〜768 件） |
| 10,000 以上 | 1 ワーカーの取り分の **1/6（64〜1024 件）** |
| 残りが少なくなったとき | 残量に応じて短くし、最後は 1 件ずつ |

以前の 1/24・最大 768 件と比べ、`con-leche` の命令数が 2.6%、`init` が 1.7% 減りました。

- **狭いアクティブ RSS 窓**: 全ワーカーが近いオフセットを並走するため、完了済みの範囲とワーカー間のギャップを次々と `MADV_DONTNEED` で解放できます。
- **末尾の横取り**: 1 件の宣言に 1 秒近くかかることもあり、その後ろの宣言が待たされます。配る区間がなくなると、手の空いたワーカーは**最も長く残っている区間の後半**を引き取ります。残りが 32 件未満なら横取りしません。引き取った宣言は自分が検査済みの宣言より前にあることがあるので、可視性の制約を守るため、空のカーネルから始めます。
- **重複の省略**: 種類・宇宙パラメータ・型・値がすべて前の宣言と同じものは検査しません（`_proof_N` や matcher の補助定義に多くあります）。前の宣言が正しければこれも正しく、間違っていればそちらが先に報告されます。
- **取りこぼしの検出**: 検査した件数が宣言数と一致しなければ、受理せずに異常終了します。

## 4. 順序独立なエラー報告と早期停止

並列実行中にワーカー $A$ が 5000 番の宣言でエラーを見つけたとしても、別のワーカー $B$ がまだ検査中の 4200 番に本当の最初のエラーがあるかもしれません。

AITP は共有の `AtomicUsize`（`first_fail_idx`、初期値 `usize::MAX`）を持ちます。

1. いずれかのワーカーが宣言 `index` で失敗したら、`first_fail_idx.fetch_min(index, Relaxed)` で更新し、ファイル順で最も前のエラーの詳細だけを残します。
2. 各ワーカーは宣言を検査する前に `index < first_fail_idx` を確認し、**より後ろの宣言は検査せずに飛ばします**。より前の宣言は最後まで検査します。

再帰の深さがワーカースレッドの上限に達した宣言は、並列検査の後で、大きなスタックと本来の上限を使って 1 件ずつ検査し直します。

これにより、**不正入力の高速拒否**と、**スレッド数に依らず最初のエラーを報告すること**を両立しています。

## 関連ページ

- 前章: [Copying-GC 評価器 `fast_eval` と健全性検証](/kernel/fast-eval.md)
- 次章: [セルフホスト PGO・非 PIE 静的リンク・計測](/build/pgo-static-link.md)

## 参考文献

1. Robert D. Blumofe, Charles E. Leiserson. *Scheduling Multithreaded Computations by Work Stealing*. JACM 46(5), pp. 720–748, 1999. https://dl.acm.org/doi/10.1145/324133.324234
2. `std::thread::scope` — Rust Standard Library Scoped Threads. https://doc.rust-lang.org/std/thread/fn.scope.html
3. Gruszka & Pestka parallel namespace-grouped checking design. https://github.com/jasisz/gruszka
4. C++ / Rust Memory Ordering (`Acquire`/`Release`/`Relaxed`) — Mara Bos, *Rust Atomics and Locks*. O'Reilly, 2023. https://marabos.nl/atomics/
