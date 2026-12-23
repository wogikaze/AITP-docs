---
title: mmap スライディング先読みとページキャッシュ解放
description: ゼロコピー mmap、MADV_WILLNEED による非同期先読みと MADV_DONTNEED 追従解放によるコールドキャッシュ高速化と RSS 抑制。
---

# `mmap` スライディング先読みとページキャッシュ解放

数 GB の NDJSON ファイルを 8 スレッドで並列スキャンする際、単純に `mmap(2)` でファイル全体をマップすると 2 つの深刻な問題が起きます。

1. **RSS の肥大化（ページキャッシュ課金）**: Linux の `RssFile` は、プロセスがページフォールトさせた `mmap` ページをそのままプロセスの RSS（`ru_maxrss`）に計上します。6.7 GB の `mathlib.ndjson` をそのまま最後まで読むと、読み込みバッファだけで **最大数 GB の RSS** が加算されてしまいます。
2. **コールドキャッシュ時の同期 I/O ストール**: 逆に `MADV_DONTNEED` だけを高頻度に呼んだり、チャンク分割で複数スレッドが離れたオフセットを同時に読むと、カーネルの暗黙的なシーケンシャル先読み（readahead）が途切れ、クラウドディスク（Hyperdisk / EBS）上で毎回メジャーフォールト待ちが発生します。

AITP は [src/reader/loader.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/reader/loader.rs) と [src/reader/parallel_ndjson.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/reader/parallel_ndjson.rs) で **スライディング `MADV_WILLNEED` 先読み＋末尾 `MADV_DONTNEED` 解放** を組み合わせ、両方の問題を同時に解決しています。

## ゼロコピー `MappedFile` とページ境界アラインメント

ファイル全体を `MAP_PRIVATE | PROT_READ` + `MADV_SEQUENTIAL` でマップし、範囲操作のユーティリティをページ境界に正しくアラインして提供します。

```rust
/// ページ境界の内側だけを MADV_DONTNEED で解放する。
/// 境界ページを巻き込むと隣接チャンクのスキャン中ページまで落としてしまうため、
/// 開始は切り上げ (div_ceil)、終了は切り捨て (floor) にする。
#[cfg(unix)]
pub(crate) fn madvise_dontneed(ptr: *const u8, length: usize) {
    const MADV_DONTNEED: i32 = 4;
    let page = page_size(); // sysconf(_SC_PAGESIZE) を OnceLock キャッシュ
    let begin = ptr as usize;
    let end = begin + length;
    let aligned_start = begin.div_ceil(page) * page;
    let aligned_end = end / page * page;
    if aligned_end > aligned_start {
        let bytes = aligned_end - aligned_start;
        unsafe {
            let _ = madvise(aligned_start as *mut std::ffi::c_void, bytes, MADV_DONTNEED);
        }
    }
}

/// 先読みは包含範囲を広げて問題ないため、開始は切り下げ (floor) にする。
#[cfg(unix)]
pub(crate) fn madvise_willneed(ptr: *const u8, length: usize) {
    const MADV_WILLNEED: i32 = 3;
    if length == 0 {
        return;
    }
    let page = page_size();
    let begin = ptr as usize;
    let aligned_start = begin & !(page - 1);
    let end = begin.saturating_add(length);
    let bytes = end - aligned_start;
    if bytes > 0 {
        unsafe {
            let _ = madvise(aligned_start as *mut std::ffi::c_void, bytes, MADV_WILLNEED);
        }
    }
}
```

### なぜ `dontneed` は内側、`willneed` は外側アラインなのか？

並列チャンクは改行位置 `\n` で分割されるため、チャンク境界は 4 KiB ページ境界の途中に来ます。

- `madvise_dontneed` で先頭を切り下げてしまうと、**隣のスレッドがまだ読んでいる直前チャンクの末尾ページ**を PTE から落としてしまい、不要な再フォールトが起きます。内側に丸めることで他スレッドへの干渉をゼロにします。
- 一方 `madvise_willneed` はカーネルへの非同期プリフェッチヒントであり、開始を切り下げても安全かつページ先頭から連続 I/O が発行されます。

## 8〜16 MiB スライディングウィンドウ制御

各ワーカーがチャンク（最大 40 MiB）をスキャンするホットループ `scan_slice_direct` では、**8 MiB ごとに処理済み範囲を解放し、同時に 8〜16 MiB 先の未読領域を非同期プリフェッチ**します。次のコードは要点の抜粋です。

```mermaid
flowchart LR
  D["0 .. released_to<br/>MADV_DONTNEED 済 (RSS 0)"] --- A["released_to .. pos<br/>スキャン中 (<= 8 MiB)"]
  A --- W["pos .. pos + 16 MiB<br/>MADV_WILLNEED 先読み済"]
  W --- U["未読領域"]
```

```rust
const WINDOW: usize = 8usize << 20; // 8 MiB
if release_mmap && buf.len() >= (1usize << 20) {
    // チャンク開始時に先頭 16 MiB を非同期先読み
    crate::reader::loader::madvise_willneed(base, buf.len().min(WINDOW * 2));
}
let mut released_to = 0usize;
let mut next_release = WINDOW;

while pos < hot_end {
    if release_mmap && pos >= next_release {
        // 通過済みの 8 MiB を即座に RSS から解放
        crate::reader::loader::madvise_dontneed(
            unsafe { base.add(released_to) },
            pos - released_to,
        );
        // 8 MiB 先の次ウィンドウを非同期先読み
        let prefetch_start = pos + WINDOW;
        if prefetch_start < buf.len() {
            crate::reader::loader::madvise_willneed(
                unsafe { base.add(prefetch_start) },
                (buf.len() - prefetch_start).min(WINDOW),
            );
        }
        released_to = pos;
        next_release = pos + WINDOW;
    }
    // ... SWAR 純粋式パース ...
}
```

さらにチャンク完了時、**チャンク単位のファイルページ（`mf.release_range`）** と **`O_TMPFILE` 上の書き出し済み `Arena::nodes`（`writer.evict_range`）** の両方を即座に `MADV_DONTNEED` で解放します。

```rust
// チャンク完了後: 入力ファイルページと書き出し済み Arena ノードの両方を解放
mf.release_range(start as usize, (end - start) as usize);
const LOAD_PRELUDE_IE: usize = 524_288;
writer.evict_range(ie_starts[idx].max(LOAD_PRELUDE_IE), ie_starts[idx + 1]);
```

先頭 512K ノード（`LOAD_PRELUDE_IE`）だけは prelude の頻出定数なので退避せず RAM に残します。

## コールドキャッシュでの実測効果

GCE `c4-standard-8`（Hyperdisk Balanced）上のコールドキャッシュ（VM 起動直後の初回実行）での実測比較です。

| コーパス | 導入前（コールド時間） | 導入後（コールド時間） | RSS 増加 |
|---|---:|---:|---:|
| `init` | 4.92 s | **1.67 s**（**-66%**） | **0 MiB** |
| `std` | 3.97 s | **2.87 s**（**-28%**） | **0 MiB** |

ページキャッシュが温まっているとき（ウォーム実行）も、`madvise` の発行頻度は 8 MiB に 1 回（6.7 GB でも計 ~840 回のシステムコール）に過ぎないため、命令数へのオーバーヘッドは 0.1% 未満です。

この計測は初版（`de05f38`）以前のもので、現在の `init` はウォーム実行で 0.50 s です。

## `MADV_DONTNEED` のファイルマップ vs 無名マップの違い

Linux の `madvise(MADV_DONTNEED)` はマッピング種別によって挙動が根本的に異なる点に注意が必要です。

| マッピング種別 | `MADV_DONTNEED` の挙動 | AITP での用途 |
|---|---|---|
| `MAP_PRIVATE` + ファイル（`MappedFile`） | ページの PTE を落とし `RssFile` を減少。再アクセス時はファイルから再読込 | 入力 NDJSON / Susz のスキャン済み範囲解放 |
| `MAP_SHARED` + `O_TMPFILE`（`BulkSlab`） | ダーティページを書き戻しつつ PTE を落とし RSS を減少。**データは保持** | 証明専用式ノードの退避 |
| `MAP_PRIVATE` + `O_TMPFILE`（`move_to_file`） | 書き込みが終わったデータをファイルへ写し、**同じ仮想アドレス**へ貼り直す。以後は再読込できるページになる | 検査中の名前・タスクの退避 |
| `MAP_PRIVATE \| MAP_ANONYMOUS` | 物理ページを破棄し、再アクセス時は **ゼロページ** で初期化 | 遅延再計算可能な `metas` や Tier-1 ヒープのページ返却 |

この 4 つの性質を正確に使い分けることが、次章以降の RSS 最小化アーキテクチャの基盤になっています。

## 関連ページ

- 前章: [並列 NDJSON ローダと SWAR/SIMD](/ingestion/parallel-ndjson.md)
- `O_TMPFILE` 退避の詳細: [Compaction と Rank ビットベクタ](/memory/compaction-rank.md)

## 参考文献

1. Linux `madvise(2)` manual page (`MADV_WILLNEED`, `MADV_DONTNEED`, `MADV_SEQUENTIAL`, `MADV_RANDOM`). https://man7.org/linux/man-pages/man2/madvise.2.html
2. Linux `mmap(2)` manual page (`MAP_PRIVATE`, `MAP_SHARED`, `MAP_NORESERVE`, `MAP_FIXED`). https://man7.org/linux/man-pages/man2/mmap.2.html
3. Mel Gorman. *Understanding the Linux Virtual Memory Manager*. Prentice Hall, 2004. https://www.kernel.org/doc/gorman/
4. Andrew Crotty, Viktor Leis, Andrew Pavlo. *Are You Sure You Want to Use MMAP in Your Database Management System?*. CIDR 2022. https://www.cidrdb.org/cidr2022/papers/p13-crotty.pdf
5. Linux Kernel Documentation — Page Cache & Readahead (`mm/readahead.c`). https://docs.kernel.org/admin-guide/mm/
