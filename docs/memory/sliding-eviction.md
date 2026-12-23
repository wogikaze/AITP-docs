---
title: スライディングウィンドウ退避と 2 層ワーカーヒープ
description: 並列検査と同期したギャップ MADV_DONTNEED 退避、非アトミックなワーカー専有 2 層ハッシュコンシングヒープ (Tier-0/Tier-1)、12 バイト Memo、Watermark ロールバック。
---

# スライディングウィンドウ退避と 2 層ワーカーヒープ

Compaction によって証明専用式を `O_TMPFILE` 領域 `[p_aligned..)` へ分離しても、型検査中にページをフォールトし続ければ再び RSS が増加します。また、各ワーカーが持つハッシュコンシングヒープ（`hc::Heap`）が無制限に膨らむと、8 スレッド分で容易に 1 GiB 以上を消費します。

AITP は **ファイル順スライディングウィンドウによるギャップ退避** と **ワーカー専有 2 層ヒープ（Tier-0 / Tier-1）** で、チェックフェーズの RSS を定数幅に封じ込めます。

## 1. スライディングウィンドウとギャップ退避 (`scheduler.rs`)

並列型検査では、各ワーカーがファイル順に近いバッチで宣言を取り出します。ワーカーごとに「今まさに検査中の宣言が参照する式範囲 `[min_ie..max_ie]`」を共有アトミック配列に公開し、全ワーカー合計で 65,536 個（`EVICT_STEP_IE`）の式を検査し終えるたびに **どのワーカーも触っていない完了済み区間（ギャップ）** を特定して `MADV_DONTNEED` で解放します。

```text
証明領域 [evict_start .. arena_total)
├───────────────┬────────┬─────────┬────────┬──────────────────┤
│ 完了済 (退避!) │ W0処理中│ ギャップ │ W1処理中│ 未到達 (RSS 0)   │
└───────────────┴────────┴─────────┴────────┴──────────────────┘
                 ↑ MADV_DONTNEED     ↑ ギャップも即座に退避
```

- **ファイルバック `nodes`**: `O_TMPFILE` 上にデータが残るため、万が一まれな後方参照が起きても透過的に再フォールトされ健全性は壊れません。
- **無名 `metas`**: `MADV_DONTNEED` でゼロページに戻ります。`META_READY_BIT == 0` がそのまま「未計算」を意味するため、再参照時は `meta_of_cold` が自動的に再計算します。

モジュールをまたぐ定義展開は、退避済みの古いページを読み戻します。そこで 8 回に 1 回（式 1 億個以上では 4 回に 1 回）は、証明領域の先頭から掃き直します。`mathlib` の最大 RSS は v0.1.0 で 817.8 MiB です。

### 1 ワーカーではアリーナを分割せずに退避する

1 ワーカーのときは [Compaction](/memory/compaction-rank.md) をせず、アリーナ全体を一時ファイルに置きます。この場合、読み戻されたページは永続式と証明専用式が混ざったまま増えていきます。そこで `/proc/self/statm` で常駐しているファイルページを調べ、上限を超えたら、検査中の窓以外をすべて退避します。

```rust
// アリーナの半分のバイト数。上限 560 MiB。
let file_budget = (arena_total * 8).min(560 << 20);
```

上限を 320 MiB まで下げると `mathlib` が同じページを何度も読み戻し、8% 遅くなりました。

## 2. 共有ヒープの罠と「ワーカー専有 2 層ヒープ」への転換

初期の AITP では 8 スレッドで 1 つのロックフリー共有ヒープを使う設計も試みましたが、次の 2 つの致命的な問題がありました。

1. **リセット頻発による +14% の命令数増**: 8 スレッドが同時に値を追加するためヒープ上限に 8 倍速く到達し、リセットに伴う再評価とキャッシュライン競合（CAS）が命令数を押し上げました。
2. **2 世代同時常駐の RSS 増**: 世代交代型 GC や共有リセット中は新旧 2 世代がメモリに同時常駐し、小〜中規模コーパス（`init`・`cedar`）の RSS 予算を圧迫しました。

現在の [src/kernel/hc/heap.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/kernel/hc/heap.rs) は **完全なワーカー専有・非アトミック・2 層仮想スラブ設計** を採用しています。

```rust
/// 28-bit 値 ID の最上位 bit (bit 27) で Tier-0 / Tier-1 を O(1) 判別
const VAL_ID_BITS: u32 = 28;
const MAX_VALS: u32 = 1 << VAL_ID_BITS;             // 268,435,456 (仮想空間のみ)
pub(super) const TIER1_VAL: u32 = 1 << (VAL_ID_BITS - 1); // bit 27 = 1 → Tier-1
```

| 層 | `V` の ID 範囲 | 格納対象 | リセット方針 |
|---|---|---|---|
| **Tier-0（閉じた値）** | `1 .. TIER1_VAL` | 自由ローカル変数を含まない値（`top == 0`：型・定数・基礎定義の WHNF） | **宣言またぎで長期保持**。Tier-1 リセットで一切消えない |
| **Tier-1（開いた一時値）** | `TIER1_VAL .. MAX_VALS` | ローカル変数を含む開いた項（`top != 0`）・証明内部の一時計算 | 上限到達時に **O(1) で in-place リセット**＋超過ページを `MADV_DONTNEED` |

### `MAP_NORESERVE` 仮想スラブと `release_range`

Tier-0 と Tier-1 は 1 本の連続仮想スラブ（`mmap` + `MAP_NORESERVE`）の前半・後半に配置されます。触っていない仮想ページは物理 RAM を 1 バイトも消費しません。

```rust
pub(super) struct Slab<T> {
    ptr: *mut T,
    cap: usize,
}

impl<T> Slab<T> {
    /// 超過使用したページを即座に OS へ返却する（4 KiB 境界アライン）
    pub(super) fn release_range(&mut self, start: usize, len: usize) {
        let elem = std::mem::size_of::<T>();
        let start_bytes = start.min(self.cap) * elem;
        let end_bytes = (start.saturating_add(len).min(self.cap) * elem)
            .next_multiple_of(4096)
            .min(self.cap * elem);
        if end_bytes > start_bytes {
            unsafe {
                libc::madvise(
                    self.ptr.cast::<u8>().add(start_bytes).cast(),
                    end_bytes - start_bytes,
                    libc::MADV_DONTNEED,
                );
            }
        }
    }
}
```

## 3. 12 バイト `Memo` とサイドテーブル分離

値のメモ化構造体 `Memo` はキャッシュ密度を高めるため **ちょうど 12 バイト** に詰めています（`const _: () = assert!(size_of::<Memo>() == 12);`）。

```rust
#[derive(Clone, Copy, Default)]
struct Memo {
    /// 推論済みの型（ABS ビットが立っていれば変換用の未検査型）
    ty: V,
    /// core WHNF（SIDE ビットが立っていれば SideMap に完全 WHNF も存在）
    core: V,
    /// 1 ステップ δ 展開結果
    delta: V,
}
```

- `top`（最大ローカル変数 ID）は Tier-0 では常に 0 なので、Tier-1 専用の別配列 `top1` にのみ保持します。
- 全値のうち一部しか持たない完全 WHNF (`wh`) や `is_prop` 情報は、空スロットを 0 とする 64-bit エントリ（`key << 32 | word`）の軽量オープンアドレス表 `SideMap` に分離しています。

## 4. Watermark ロールバックとサイズ連動ヒープ上限

1 つの巨大な証明（例：大規模 `decide` や深い等価判定）の途中で Tier-1 が数百万値まで急膨張することがあります。`h_eq_after_miss` や `h_check_miss` では入口でウォーターマーク `(v1_mark, a1_mark, r1_mark)` を記録し、単一呼び出しで巨大なスパイクが発生した直後に **Tier-1 をその場でロールバック** します（償却コストを $O(\text{total})$ に保つため `dv1 * 4 >= keep_v1` の条件付き）。

```rust
if (cur_v1 >= 3_000_000 && dv1 >= 786_432 && dv1.saturating_mul(4) >= keep_v1)
    || (cur_a1 >= 12_000_000 && da1 >= 3_145_728 && da1.saturating_mul(4) >= keep_a1)
{
    self.hc.rollback_tier1(v1_mark, a1_mark, r1_mark);
}
```

さらに、ワーカーあたりの上限 `heap_limit_for(arena_nodes, threads)` を入力の式数とスレッド数で決めます（[src/kernel/hc/mod.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/kernel/hc/mod.rs)）。閉じた値（Tier-0）の数の上限は次の通りです。

| 式の数 | 1 ワーカー | 2〜5 ワーカー | 6 ワーカー以上 |
|---|---:|---:|---:|
| 10 万未満 | 24,000（2 万以上は 40,900） | 8,000 | 8,000 |
| 50 万未満 | 64,000 | 64,000 | 40,000 |
| 100 万未満 | 160,000 | 160,000 | 160,000 |
| 800 万未満 | 1,550,000 | 202,000 | **100,000** |
| 1,350 万未満 | 1,550,000 | 278,000 | **100,000** |
| 1,600 万未満 | 1,550,000 | 205,000 | **100,000** |
| 3,200 万未満 | 510,000 | 510,000 | **100,000** |
| それ以上（`mathlib` など） | 415,000 | 415,000 | **100,000** |

ローカル変数を含む開いた値（Tier-1）は次々に入れ替わるので、**L2 キャッシュに収まること**が重要です。`c4-standard-8` は 8 vCPU = 4 コア × 2 スレッドで、6 ワーカー以上では 2 つのワーカーが 1 コアの L2 を分け合います。そこで上限は「閉じた値の 1/4、6 ワーカー以上では最大 50,000 個」とし、閉じた値を 100,000 個にした現在は 25,000 個です。閉じた値を多く持っていた時点の計測では、96,000 個から 50,000 個に減らすだけで `init`・`std`・`cedar`・`con-leche` が 2〜4% 速くなり、命令数の増加は 1% 以内でした。

8 ワーカーでは、ヒープの合計が最大 RSS の大半を占めます。閉じた値を 560,000 個から 100,000 個へ減らすと、`std`・`cedar`・`con-leche` の命令数は 5〜8% 増えます。それでもキャッシュに載る割合が増えるため、**時間は変わらず、RSS は 150〜200 MiB 減りました**。これより小さくすると時間も延びます。逆に 1 ワーカーではヒープが 1 つで済むので、大きく取って再計算を減らします。

## 関連ページ

- 前章: [Compaction と Rank ビットベクタ](/memory/compaction-rank.md)
- 次章: [アロケータ戦略と THP 制御](/memory/allocator-thp.md)

## 参考文献

1. Jean-Christophe Filliâtre, Sylvain Conchon. *Type-Safe Modular Hash-Consing*. ML Workshop, 2006. https://usr.lmf.cnrs.fr/~jcf/publis/hash-consing2.pdf
2. Henry Lieberman, Carl Hewitt. *A Real-Time Garbage Collector Based on the Lifetimes of Objects* (Generational hypothesis). CACM 26(6), 1983. https://dl.acm.org/doi/10.1145/358141.358147
3. Paul R. Wilson. *Uniprocessor Garbage Collection Techniques*. IWMM 1992. https://link.springer.com/chapter/10.1007/BFb0017182
4. Linux `mmap(2)` (`MAP_NORESERVE`) & `madvise(2)` (`MADV_DONTNEED`). https://man7.org/linux/man-pages/man2/madvise.2.html
