---
title: アロケータ戦略と THP 制御
description: glibc mallopt (M_MMAP_THRESHOLD / M_TRIM_THRESHOLD) による即座の OS 返却、musl ビルドの動的 mimalloc 切替、PR_SET_THP_DISABLE とサイズ連動 THP ポリシー。
---

# アロケータ戦略と THP 制御

Rust プログラムの最大 RSS と小入力の命令数は、アプリケーションのアルゴリズムだけでなく **C ランタイムのヒープアロケータと Linux カーネルの Transparent Huge Pages (THP)** の挙動に大きく左右されます。

AITP の [src/main.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/main.rs) では、実行ターゲット（glibc / musl）と入力ファイルサイズに応じて、**最初のヒープ確保が走る前に** アロケータと THP ポリシーを精密に制御しています。

## 1. glibc ビルド：`mallopt` で動的 mmap 閾値上昇を封じる

Arena の公式ビルド（`scripts/arena-build.sh`）は Nix の静的 glibc を使います。glibc `malloc`（ptmalloc2）には **動的 mmap 閾値調整（dynamic mmap threshold）** という仕様があり、一度 32 MiB 級の大きなバッファを `free` すると、以後は 32 MiB 未満の確保を `mmap` ではなく `brk`（ヒープ領域）から行うようになります。

その結果、並列ロード中の一時テーブル（`ChunkScanResult` のパッチ配列や `Name` 解決バッファ）を `drop` しても **`munmap` されず ptmalloc2 のフリーリストに居座り続け、その後に始まる並列型検査のメモリと合算されて最大 RSS が数百 MiB 膨らむ** という現象が起きます。

AITP は `main()` 先頭で `mallopt` を呼び出し、閾値を 256 KiB に固定することで動的エスカレーションを無効化します。

```rust
#[cfg(all(target_os = "linux", target_env = "gnu"))]
{
    // glibc の mmap 閾値動的引き上げ (最大 32 MiB) を無効化し、
    // 256 KiB 以上の一時ロードテーブルやリサイズ済みハッシュ表を
    // drop 時に即座に munmap で OS へ返却する。
    const M_TRIM_THRESHOLD: std::ffi::c_int = -1;
    const M_MMAP_THRESHOLD: std::ffi::c_int = -3;
    unsafe extern "C" {
        fn mallopt(param: std::ffi::c_int, value: std::ffi::c_int) -> std::ffi::c_int;
    }
    unsafe {
        mallopt(M_MMAP_THRESHOLD, 256 * 1024);
        mallopt(M_TRIM_THRESHOLD, 256 * 1024);
    }
}
```

glibc の `mallopt(3)` 仕様により、`M_MMAP_THRESHOLD` を明示的に設定すると動的閾値調整機能そのものが自動的に OFF になります。

## 2. musl ビルド：16 KiB 境界でのシステムアロケータ / `mimalloc` 動的切替

通常のリリースビルド（`x86_64-unknown-linux-musl`）では musl の標準アロケータ `mallocng` が並列ワークロードでロック競合しやすいため、`mimalloc` を利用します。

しかし、**1 KiB〜10 KiB の小テスト（Arena の `tutorial/`・`renovation/` 等 400 件以上）で `mimalloc` を初期化すると、プロセス開始時のセグメント予約・フォールトだけで数 MiB の RSS と数十万命令が余計にかかります**。

そこで AITP は `mimalloc` をプロセスコンストラクタ無効（`MI_PRIM_HAS_PROCESS_ATTACH=0`）でビルドし、`main()` でファイルサイズを確認するまでシステムアロケータで動かし、**16 KiB 以上の入力のときだけ手動で `_mi_auto_process_init()` を呼んで `mimalloc` へ切り替えます**。

```rust
const SMALL_INPUT: u64 = 16 << 10; // 16 KiB

// 引数コピーをスタック上の固定配列へ退避し、システムアロケータ上の
// ヒープポインタを 0 個にしてから安全に mimalloc へ切り替える
fn switch_to_mimalloc(path: Option<OsString>) -> Option<OsString> {
    let mut buf = [0u8; 4096];
    let len = path.as_deref().map_or(0, |p| p.as_bytes().len());
    if len > buf.len() { return path; }
    if let Some(p) = path.as_deref() {
        buf[..len].copy_from_slice(p.as_bytes());
    }
    let some = path.is_some();
    drop(path);              // 旧アロケータ上の全オブジェクトを解放
    heap::use_mimalloc();    // 以後の全確保を mimalloc へ切替
    some.then(|| OsString::from_vec(buf[..len].to_vec()))
}
```

この「ゼロ残存ポインタ切替」により、小テストでは 2.8 MiB RSS・最小起動命令数を達成しつつ、大規模テストでは `mimalloc` の並列スケーラビリティを享受できます。

## 3. `PR_SET_THP_DISABLE` による 3 段階 THP 制御

Linux の Transparent Huge Pages (THP = 2 MiB ページ) は、大規模な連続配列（永続 `Arena::nodes` や `RawNameSlab`）では TLB ミスを劇的に減らします。一方、小規模な入力や断片化した小オブジェクト用ヒープに THP が適用されると、**数 KiB しか触っていない領域のために 2 MiB 丸ごとゼロ初期化＋RSS 計上**されてしまいます。

AITP は `main()` 開始直後に `prctl(PR_SET_THP_DISABLE, 1)` で一時的にプロセス全体の THP を無効化し、入力サイズを確認してから 3 つのポリシーへ分岐します。

| 入力サイズ | ポリシー (`HeapPages`) | 挙動 |
|---|---|---|
| `< 16 MiB` の通常ファイル | `OnGrowth` | 最初は 4 KiB ページのまま開始。もし小さな入力が巨大な計算（`perf/grind-*` 等）へ展開して RSS が 32 MiB を超えた瞬間だけ `PR_SET_THP_DISABLE = 0` で THP を有効化 |
| `>= 16 MiB`（musl） | `Small` | 汎用ヒープは 4 KiB ページを維持し、明示的に `MADV_HUGEPAGE` を指定した巨大スラブ（`BulkSlab`・`RawNameSlab`）だけ 2 MiB ページ化 |
| `>= 16 MiB`（glibc）/ stdin | `Inherited` | OS のデフォルト THP 設定を復元 |

小さな入力では、プログラム自身のコードページも無視できません。Linux はコードを 1 か所読むと周囲 64 KiB をまとめてマップするため、AITP はコード領域を 16 KiB 単位でマップし直し、使わないコードが RSS に載るのを防いでいます。

```rust
// 小入力の途中から巨大な計算へ膨らんだ場合だけ THP を動的に有効化
#[cold]
fn check_rss() {
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) } == 0
        && usage.ru_maxrss >= 32 * 1024 // 32 MiB 到達
        && ARMED.swap(false, Ordering::Relaxed)
    {
        super::huge_pages::enable();
    }
}
```

## 関連ページ

- 前章: [スライディング退避と 2 層ワーカーヒープ](/memory/sliding-eviction.md)
- ビルド時の静的 glibc リンク最適化: [セルフホスト PGO・非 PIE 静的リンク・計測](/build/pgo-static-link.md)

## 参考文献

1. Linux `mallopt(3)` manual page (`M_MMAP_THRESHOLD`, `M_TRIM_THRESHOLD`). https://man7.org/linux/man-pages/man3/mallopt.3.html
2. Linux `prctl(2)` manual page (`PR_SET_THP_DISABLE`). https://man7.org/linux/man-pages/man2/prctl.2.html
3. Daan Leijen, Benjamin Zorn, Leonardo de Moura. *Mimalloc: Free List Sharding in Action*. APLAS 2019 (Microsoft Research). https://www.microsoft.com/en-us/research/publication/mimalloc-free-list-sharding-in-action/
4. Linux Kernel Documentation — Transparent Hugepage Support. https://docs.kernel.org/admin-guide/mm/transhuge.html
5. glibc `malloc/malloc.c` — Dynamic mmap threshold implementation. https://sourceware.org/git/?p=glibc.git;a=blob;f=malloc/malloc.c
