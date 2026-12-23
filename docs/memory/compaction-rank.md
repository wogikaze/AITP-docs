---
title: Compaction と Rank ビットベクタ (CompactRemap)
description: 証明専用ノード約 8 割を O_TMPFILE 分割 VMA へ分離する Compaction、Vec<u32> 880 MiB を 41 MiB に圧縮した CompactRemap の数学と同値性・実装。
---

# Compaction と Rank ビットベクタ (`CompactRemap`)

Lean エクスポートにおける式ノードの統計を取ると、**後の宣言から参照されうる永続式（定数の型・定義本体・帰納型・リカーサ規則）は全体の 2 割弱に過ぎず、残りの約 8 割は単一定理の証明内部でしか使われない「証明専用式」**です。

しかし、元の NDJSON ファイルでは永続式と証明専用式が全ページに混在しています。そのままでは証明チェックが終わっても同じ 4 KiB ページ内に永続式が 1 つ残っているだけでページを解放できません。

AITP の [src/arena/interner.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/arena/interner.rs) は **永続／証明分離 Compaction** と **簡潔データ構造 `CompactRemap`（Rank ビットベクタ）** によってこの問題を解決し、導入時に `mathlib` の最大 RSS を **1,855 MiB → 875 MiB** まで半減させました。

## 1. 分割仮想アドレス空間 `BulkSlab::alloc_split`

Compaction は全 $n$ ノードを 2 領域に再配置します。

```text
仮想アドレス空間（連続した 1 本のポインタ base_flat からアクセス）
┌──────────────────────────────────┬─────────────────────────────────────────┐
│ [0 .. p_aligned)  永続領域 (~20%) │ [p_aligned .. p_aligned + q) 証明領域 (~80%) │
│ MAP_PRIVATE | MAP_ANONYMOUS      │ MAP_SHARED + O_TMPFILE (実ディスク)      │
│ 2 MiB THP (MADV_HUGEPAGE) 常駐   │ 4 KiB ページ / MADV_RANDOM + DONTNEED    │
└──────────────────────────────────┴─────────────────────────────────────────┘
```

注目すべき実装トリックは、**異なるバッキングストア（無名 THP RAM と `O_TMPFILE` ファイル）を `MAP_FIXED` で 1 本の連続仮想アドレス空間に継ぎ目なく貼り合わせている点**です。

```rust
#[cfg(target_os = "linux")]
fn alloc_split(p_bytes: usize, q_bytes: usize) -> Option<Self> {
    // 1. まず連続する仮想アドレス範囲 [0..p_bytes + q_bytes) を PROT_NONE で予約
    let base = unsafe {
        mmap(std::ptr::null_mut(), total, PROT_NONE,
             MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0)
    };
    // 2. 前半 [0..p_bytes) に無名メモリを MAP_FIXED で上書き（2 MiB THP 有効化）
    let p_ptr = unsafe {
        mmap(base, p_bytes, PROT_READ | PROT_WRITE,
             MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0)
    };
    if p_bytes >= (2 << 20) {
        unsafe { madvise(base, p_bytes, MADV_HUGEPAGE); }
    }
    // 3. 後半 [p_bytes..total) に実ディスク O_TMPFILE を MAP_SHARED | MAP_FIXED で接続
    let q_target = unsafe { (base as *mut u8).add(p_bytes) as *mut std::ffi::c_void };
    let q_ptr = unsafe {
        mmap(q_target, q_bytes, PROT_READ | PROT_WRITE,
             MAP_SHARED | MAP_FIXED, fd, 0)
    };
    unsafe { close(fd); } // マッピングがファイル記述子を保持するため fd は即クローズ可
    // ...
}
```

この構造により、型検査中のノード参照は **`if index < p_aligned` のような分岐を一切持たず**、`*base_flat.add(index)` の 1 命令のまま、後半領域だけを `MADV_DONTNEED` で自由に RSS から追い出せます。また `O_TMPFILE` は `statfs(2)` で `TMPFS_MAGIC` / `RAMFS_MAGIC` を除外して必ず実ディスク上に作成するため、退避が tmpfs の RAM を消費してしまう罠も防いでいます。

## 2. 到達性解析と長距離エッジ昇格

永続ルート（参照される定数の型・定義本体・全帰納型・リカーサ規則）から逆順スキャンで到達可能ノードを `bits: Vec<u64>`（1 bit/node）にマークします。

さらに、ロードフェーズで「512K ノード（`long_edge_distance() = 524_288`）以上離れた過去ノードを参照するエッジ」を `long_edge_bits` に事前記録しておき、それらも永続領域へ昇格させます。到達性のマーク付けは最大 8 スレッドで並列に行います。これにより、後続の定理が遠い過去の証明部分項を稀に参照しても、すでに退避済みの `O_TMPFILE` ページを再フォールトする頻度をほぼゼロに抑えます。

## 3. `Vec<u32>`（880 MiB）から `CompactRemap`（41 MiB）へ

従来の実装では、旧 ID → 新 ID の対応表を `remap: Vec<u32>` として確保していました。しかし 1.13 億〜2.2 億ノード級では **`remap` 単体で 450〜880 MiB** を消費し、Compaction の瞬間ピーク RSS を押し上げる最大要因になっていました。

ここで、Compaction の再配置写像は **永続領域・証明領域のそれぞれ内部で元の順序を保つ（order-preserving）** ことに注目します。つまり、ある旧インデックス $i \in [0, n)$ のビット $b_i \in \{0, 1\}$（1 = 永続、0 = 証明）に対し、区間 $[0, i)$ にある 1 の個数を $\mathrm{rank}_1(i)$ とおくと、新 1-based `ExprId` は一意に次式で定まります：

$$
\mathrm{map\_raw}(i) = \begin{cases}
\mathrm{rank}_1(i) + 1 & (b_i = 1) \\
p_{\mathrm{aligned}} + (i - \mathrm{rank}_1(i)) + 1 & (b_i = 0)
\end{cases}
$$

これを 64-bit ワード単位の累積 popcount 配列 `cum: Vec<u32>` と、すでに到達性解析で構築済みの `bits: Vec<u64>` のペアとして保持するのが `CompactRemap` です。

```rust
/// 0.1875 B/node（bits 1/8 B + cum 4/64 B）の双射リマップ構造体
pub(crate) struct CompactRemap {
    bits: Vec<u64>,
    cum: Vec<u32>,
    p_aligned: u32,
    n: usize,
    p: usize,
}

impl CompactRemap {
    /// [0..idx) に含まれる永続ビット (1) の個数
    #[inline(always)]
    pub(crate) fn rank1(&self, idx: usize) -> usize {
        if idx >= self.n {
            return self.p;
        }
        let w = idx >> 6;
        let bit = idx & 63;
        let word = unsafe { *self.bits.get_unchecked(w) };
        let base = unsafe { *self.cum.get_unchecked(w) } as usize;
        base + (word & ((1u64 << bit) - 1)).count_ones() as usize
    }

    #[inline(always)]
    pub(crate) fn rank0(&self, idx: usize) -> usize {
        idx.min(self.n) - self.rank1(idx)
    }

    /// 0-based 旧インデックス → 1-based 新 raw ExprId
    #[inline(always)]
    pub(crate) fn map_raw(&self, idx: usize) -> u32 {
        let w = idx >> 6;
        let bit = idx & 63;
        let word = unsafe { *self.bits.get_unchecked(w) };
        let base = unsafe { *self.cum.get_unchecked(w) };
        let rank1 = base + (word & ((1u64 << bit) - 1)).count_ones();
        if ((word >> bit) & 1) != 0 {
            rank1 + 1
        } else {
            self.p_aligned + (idx as u32 - rank1) + 1
        }
    }
}
```

### メモリだけでなく速度も向上する理由

1. **メモリ 21.3 分の 1**: `4.0 B/node` → **`0.1875 B/node`**。2.2 億ノードなら **880 MiB → 41 MiB**、`mathlib`（1.13 億ノード）なら **452 MiB → 21 MiB**。
2. **L3 キャッシュ常駐**: 880 MiB 配列へのランダム参照はほぼ 100% DRAM アクセスになりますが、21〜41 MiB の `bits + cum` は現代サーバー CPU の L3 キャッシュに収まり、x86-64 では `bzhi` + `popcnt` のわずか数命令で完結します。
3. **書き込み側（`dst`）の `popcnt` ゼロ化**: 64K ノード単位の並列タイル（`s_start = s << 16`、必ず 64 の倍数）の先頭で `next_p = cum[s_start >> 6]`、`next_q = p_aligned + (s_start - next_p)` を 1 回初期化すれば、タイル内の全 `dst` は単純な `+1` インクリメントだけで計算できます。
4. **ウェーブ退避の O(1) 化**: 書き出し完了済みの証明領域上限は `remap.rank0(wave_end_ie)` で O(1) 取得でき、ウェーブごとに旧スラブと新 `q` スラブの両方を即座に `MADV_DONTNEED` で解放します。

## 4. 分割するかどうかの閾値

`compact_min_nodes()` は、式がいくつ以上あれば分割するかを決めます。Compaction 自体が安くなるたびに、`16_000_000` → `8_000_000` → **`4_000_000`** と下げてきました。v0.1.0 では `init` も分割されます。分割に約 20 ms かかりますが、最大 RSS は 348 MiB から 174 MiB に下がりました（ワーカーごとのヒープ縮小も合わせた値）。

式が 800 万個未満なら、ローダはノードをファイルではなくメモリに置きます。そのほうが速く、ワーカーのヒープが膨らむ前に分割で解放されるからです。

**1 ワーカーのときは分割しません。** 分割には命令数の約 5% がかかり、1 ワーカーではそれを取り戻せないからです。代わりに、式が 100 万個以上ならアリーナ全体を無名の一時ファイルに置き、検査済みの範囲を退避します。

```rust
pub(crate) fn compact_min_nodes() -> usize {
    static MIN: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    *MIN.get_or_init(|| {
        if std::env::var("AITP_COMPACT_FORCE").is_ok_and(|v| v == "1") {
            1_000_000 // PGO の学習用
        } else if one_worker() {
            usize::MAX
        } else {
            4_000_000
        }
    })
}
```

| コーパス | `CompactRemap` 導入前 | `de05f38` | v0.1.0 |
|---|---:|---:|---:|
| `std` | 417.1 MiB | 252.0 MiB | **200.9 MiB** |
| `cedar` | 437.3 MiB | 272.0 MiB | **222.5 MiB** |
| `con-leche` | 506.6 MiB | 372.6 MiB | **289.4 MiB** |
| `mathlib` | 1854.9 MiB | 875.4 MiB | **817.8 MiB** |

v0.1.0 での減少は、閾値だけでなく[ワーカーヒープの縮小](/memory/sliding-eviction.md)と[名前のファイル退避](/ingestion/name-level-interning.md)も合わせた結果です。

## 関連ページ

- 前章: [8B パック式表現と SoA メタデータ](/memory/packed-arena.md)
- 次章: [スライディング退避と 2 層ワーカーヒープ](/memory/sliding-eviction.md)

## 参考文献

1. Guy Jacobson. *Space-efficient Static Trees and Graphs* (Rank/Select succinct data structures). FOCS 1989. https://ieeexplore.ieee.org/document/63533
2. Gonzalo Navarro. *Compact Data Structures: A Practical Approach*. Cambridge University Press, 2016. https://users.dcc.uchile.cl/~gnavarro/CDSbook/
3. Sebastiano Vigna. *Broadword Implementation of Rank/Select Queries*. WEA 2008. https://vigna.di.unimi.it/ftp/papers/Broadword.pdf
4. Linux `open(2)` (`O_TMPFILE`) & `fallocate(2)` manual pages. https://man7.org/linux/man-pages/man2/open.2.html
5. Kefir proof-expression eviction ideas (Lean Kernel Arena discussions). https://github.com/dmitrykorolev/kefir
