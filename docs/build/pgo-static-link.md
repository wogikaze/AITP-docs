---
title: セルフホスト PGO・非 PIE 静的リンク・プロファイリング
description: scripts/arena-build.sh の 2モード＋小型 56 fixture PGO 学習、crtbeginS.o 差し替えによる .eh_frame 40万命令起動コスト削除、SIGPROF と attribution プロファイリング基盤。
---

# セルフホスト PGO・非 PIE 静的リンク・プロファイリング

アルゴリズムとメモリレイアウトを極限まで詰めた後、最後に **10〜15% の命令数削減と小テストの起動コスト半減** をもたらすのが、コンパイラ・リンカ・プロファイリング層の最適化です。

本章では [scripts/arena-build.sh](https://github.com/wogikaze/AITP/blob/v0.1.0/scripts/arena-build.sh) に実装されたビルド技術と、AITP 内蔵のプロファイリング基盤を解説します。

## 1. セルフホスト 2 モード＋小型 fixture PGO

PGO (Profile-Guided Optimization) は、分岐予測ヒント・ホット／コールド関数分離・インライン展開判断を実データに基づいて最適化する手法です。しかしプロファイルファイルをリポジトリにコミットする方式は、LLVM バージョン不一致やコード変更による `hash mismatch` で簡単に劣化します。

AITP は **ビルド時にその場の `rustc` 自身で計測ビルド→学習→最適化ビルドを完結させるセルフホスト PGO** を採用し、`mismatched == 0` をビルド条件として強制しています。

### 学習ワークロードの 3 系統

単一の学習入力（例：`Init` だけ）では、大規模コーパスでのみ動く Compaction パスや、小テスト専用の単スレッドローダが「実行回数 0 = コールドコード」と誤認され、かえって遅くなります。AITP は 1 回のビルドで 3 系統の実行パスを合算して学習します。

```bash
# 1. アトミックカウンタ有効化（並列ワーカーでのカウンタ欠落を防止）
RUSTFLAGS="$RUSTFLAGS -Cprofile-generate=$work/raw -Cllvm-args=-instrprof-atomic-counter-update-all" \
    "${build[@]}"

# 2. Pass 1..2: Compaction + Tier-0/1 リセット経路を学習 (cslib / nse / mathlib 向け)
#    Pass 3:    アリーナを分割しない 1 ワーカーの経路を学習
for run in $(seq "${PGO_REPEAT:-3}"); do
    if (( run <= 2 )); then
        AITP_COMPACT_FORCE=1 AITP_HC_HEAP=190000 \
            LLVM_PROFILE_FILE="$work/raw/$run-%p-%m.profraw" "$BIN" "$input" >/dev/null || [[ $? == 1 ]]
    else
        AITP_THREADS=1 \
            LLVM_PROFILE_FILE="$work/raw/$run-%p-%m.profraw" "$BIN" "$input" >/dev/null || [[ $? == 1 ]]
    fi
done

# 3. 小型 56 fixture で単スレッドローダ・リテラル・eta・射影経路も学習
for fix in "$root"/tests/spec-diff/fixtures/accept/{Literal,Eta,ProjQuot}*.ndjson; do
    [[ -f $fix ]] || continue
    LLVM_PROFILE_FILE="$work/raw/small-%p-%m.profraw" "$BIN" "$fix" >/dev/null || [[ $? == 1 ]]
done

"$profdata" merge -o "$work/aitp.profdata" "$work/raw"/*.profraw
```

`mathlib` での PGO 効果は顕著で、同一ソースコード (`de05f38`) でも **非 PGO 313.8 G 命令 → PGO 282.3 G 命令（-10.0%）** の削減を達成しています。

### 学習する CPU と動かす CPU を分ける

PGO には、計測版のバイナリをその場で実行できる CPU が要ります。環境変数 `TARGET_CPU` を渡すと、**学習は手元の CPU 向け、最終ビルドだけ指定した CPU 向け**になります。

- 計測用 VM へ送るバイナリは `TARGET_CPU=emeraldrapids` で作り、VM 上ではビルドしません。
- [v0.1.0 の配布バイナリ](https://github.com/wogikaze/AITP/releases/tag/v0.1.0)は `TARGET_CPU=x86-64-v3` で作っています。AVX2 対応の x86-64 Linux で動きます。

Arena の公開値は、計測機の CPU に合わせたビルド（`-Ctarget-cpu=native`）によるものです。配布バイナリの速度は同じ条件では計測していません。

## 2. 非 PIE 静的 glibc リンクと `crtbeginS.o` 差し替えトリック

Lean Kernel Arena には 400 件以上の超小規模テストがあり、1 件の型チェック自体が数十万命令で終わります。ここで Linux の動的リンク（`ld-linux.so` + `libc.so` のマップと再配置）は、毎回 **約 1.3 MiB の余計な RSS と数十万命令** を消費します。

そこで AITP は Arena の Nix 環境から一致する `glibc.static`（`libc.a`）を取得し、**`-Ctarget-feature=+crt-static -Crelocation-model=static`** で完全静的・非 PIE バイナリをリンクします。

### 隠れた罠：`crtbeginT.o` の `.eh_frame` 登録による 40 万命令コスト

ところが GCC で静的非 PIE バイナリをリンクすると、デフォルトのスタートアップオブジェクト **`crtbeginT.o`** のコンストラクタ（`frame_dummy` → `__register_frame_info`）が起動時に走り、`libgcc` のアンワインダが **7,000 個以上の `.eh_frame` FDE エントリを全スキャンして約 40 万命令** を毎回消費してしまいます。

一方、PIE / 動的バイナリ用の **`crtbeginS.o`** は起動時登録を一切行わず、例外発生時のみ `PT_GNU_EH_FRAME` と `dl_iterate_phdr`（静的 glibc にも存在する！）からフレームを検索します。

`scripts/arena-build.sh` は一時ディレクトリにシンボリックリンクを作り、GCC の `-B` オプションでスタートアップファイルを差し替えることで、**例外安全性を保ったまま起動時の 40 万命令を丸ごと消去**しています。

```bash
mkdir "$work/crt"
ln -s "$(cc -print-file-name=crtbeginS.o)" "$work/crt/crtbeginT.o"
ln -s "$(cc -print-file-name=crtendS.o)" "$work/crt/crtend.o"
RUSTFLAGS="$RUSTFLAGS -Clink-arg=-B$work/crt"
```

さらにビルド後に `head -c 4096 "$dest/aitp" | grep -qa 'ld-linux'` を検証し、誤って動的バイナリになっていないことを自動アサートします。

## 3. 内蔵プロファイリング基盤 (`AITP_DIAG` / `SIGPROF` / `attribution`)

「推測せず測る」を支える 3 層の内蔵計測機構を備えています。

| モード | 有効化方法 | 取得できる情報 | リリースビルドへの影響 |
|---|---|---|---|
| **ランタイム診断** | `AITP_DIAG=basic\|detailed\|trace` | 1 秒ごとの進捗・宣言名・`rss`/`peak`・`hc` リセット回数・遅い宣言トレース | 原子フラグ 1 回の判定のみ（OFF 時はゼロコスト） |
| **`SIGPROF` サンプリング** | `AITP_PROFILE=1`（`force-frame-pointers=yes` で別 `--target-dir` ビルド） | ホット関数別・コールスタック別の CPU 時間分布 | デフォルト OFF |
| **詳細帰属計測** | `--features attribution` / `--features profile` | `perf` と併用したハッシュ表プローブ回数・アロケーション種別・スラブ常駐ページ数 (`mincore`) | `cfg` でコンパイル時完全消去 |

特に `--features attribution` の `residency::chunks` は Linux の `mincore(2)` を使って `Arena::nodes` や `metas` のうち実際に物理 RAM に常駐しているページ数を直接計測でき、`MADV_DONTNEED` 退避が意図通り効いているかを定量検証できます。

## 関連ページ

- 計測結果のまとめ: [ベンチマーク手法と Arena 実測](/architecture/benchmarks.md)
- アロケータとの連携: [アロケータ戦略と THP 制御](/memory/allocator-thp.md)
- 次章: [参考文献・関連プロジェクト一覧](/references.md)

## 参考文献

1. Rust Compiler Book — Profile-Guided Optimization (PGO). https://doc.rust-lang.org/rustc/profile-guided-optimization.html
2. LLVM Documentation — Instrumentation-based PGO (`-instrprof-atomic-counter-update-all`). https://clang.llvm.org/docs/UsersManual.html#profile-guided-optimization
3. MaskRay (Fangrui Song). *All About `.eh_frame` and `PT_GNU_EH_FRAME`*. https://maskray.me/blog/2020-11-08-stack-unwinding
4. GCC Internals — Linker Options (`-Bprefix`, `crtbeginT.o` vs `crtbeginS.o`). https://gcc.gnu.org/onlinedocs/gcc/Directory-Options.html
5. Linux `mincore(2)` & `setitimer(2)` (`SIGPROF`) manual pages. https://man7.org/linux/man-pages/man2/mincore.2.html
