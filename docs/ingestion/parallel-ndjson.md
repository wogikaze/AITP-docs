---
title: 並列 NDJSON ローダと SWAR/SIMD スキャン
description: 末尾プローブによる事前配列確保、tail-shrinking チャンク分割、8バイト SWAR 数値パース、AVX2/SSE2 スキャン、ScannedDecl ビットパック設計。
---

# 並列 NDJSON ローダと SWAR/SIMD スキャン

`mathlib.ndjson` は 6.7 GB・約 1.2 億行の NDJSON ファイルです。これを汎用 JSON パーサ（`serde_json`）で単スレッド読み込みすると、それだけで 20 秒以上・数百億命令を消費します。

AITP の [src/reader/parallel_ndjson.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/reader/parallel_ndjson.rs) は、**`lean4export` 3.1/3.2 の構造的不変条件を活かしたシングルパス並列ローダ**を実装し、6.7 GB のパース・式構築・名前解決を並列に行います。逐次ローダと比べた差は大きく、後述するフォールバックの事例では `mathlib` の時間が 15.82 s から 12.47 s に変わりました。

## 1. 末尾プローブと事前サイズ確定

`lean4export` は式 ID (`ie`) と名前 ID (`in`) を 0 / 1 から連番で出力します。これを利用し、ファイルの末尾数 KiB だけを読んで最大 ID (`last_ie`, `last_in`) を 5 ms 未満で取得します。

```rust
let (Some(last_ie), Some(last_in)) = probe_last_ie_in(file, data_start, file_len) else {
    return Ok(None); // 非標準配置なら安全に逐次ローダへフォールバック
};
let total_ie = (last_ie as usize) + 1;
let total_in = (last_in as usize) + 1;
```

これにより次の 2 つが同時に実現します。

1. `Arena::nodes`（全 `total_ie` スロット）と `RawNameSlab`（全 `total_in` スロット）を **最初に 1 回だけ** 一括確保でき、リサイズやコピーが一切発生しません。
2. ファイル全体をチャンク分割して各チャンク先頭の `(ie_start, in_start)` を並列プローブすれば、**各チャンクが `Arena::nodes[ie_start..ie_end]` と `raw_names[in_start..in_end]` の互いに素なスライスを排他所有**できます。スキャン中のロック・アトミック操作は完全にゼロになります。

### Tail-Shrinking チャンク分割

チャンクサイズを均等にすると、最後の 1 チャンクが遅いコアに当たったときに他スレッドが遊んでしまいます（straggler 問題）。AITP はファイル後半に向けてチャンクを段階的に小さくします（`40 MiB → 12 MiB → 4 MiB`）。

```rust
let frac = ((cur_off - data_start) as f64) / (data_len.max(1) as f64);
let step: u64 = if data_len < (128 << 20) {
    (data_len / (workers as u64 * 4).max(1)).max(1 << 20)
} else if frac < 0.72 {
    40 << 20
} else if frac < 0.90 {
    12 << 20
} else {
    4 << 20
};
```

前半は 40 MiB の大きなチャンクでスケジューリングと先読みのオーバーヘッドを極小化し、終盤の 10% を 4 MiB に細分化することで、8 スレッドがほぼ同時にフェーズ 1 を完了できます。

## 2. 純粋式レコードの 8 バイト SWAR 数値パース

`lean4export` 行の約 97% は `app`・`lam`・`forallE`・`bvar` といった定型 JSON です。たとえば：

```json
{"app":{"arg":12345,"fn":12344},"ie":12346}
```

AITP はホットパスで `serde_json` を一切呼ばず、リテラル比較（8 バイト単位の `u64` unaligned read）と **SWAR (SIMD Within A Register)** による 8 桁並列 10 進パースを組み合わせます。v0.1.0 の高速スキャナは、式のほかに名前と `Const` のレコードも直接読みます。

### 8 バイト一括 10 進パース（SWAR）

```rust
// 8 バイト分の ASCII 数字を一括検証・数値化する SWAR パース
let w = unsafe { (ptr as *const u64).read_unaligned() }.to_le();
let d = w.wrapping_sub(0x3030_3030_3030_3030); // 各バイトから '0' を減算
// '0'..'9' 以外のバイトは bit 7 が立つ
let not_digit = (d | d.wrapping_add(0x7676_7676_7676_7676)) & 0x8080_8080_8080_8080;
let n = (not_digit.trailing_zeros() >> 3) as usize; // 先頭の連続数字桁数 (0..=8)

// 有効桁 n だけを残して上位側へ右詰めし、3 回の乗算で 10進→2進変換
let shift = (8 - n) << 3;
let digits = d << shift; // 最上位バイトが最初の桁
let x = ((digits & 0x0F00_0F00_0F00_0F00) >> 8) + ((digits & 0x000F_000F_000F_000F) * 10);
let x = ((x & 0x00FF_0000_00FF_0000) >> 16) + ((x & 0x0000_00FF_0000_00FF) * 100);
let val = ((x >> 32) + ((x & 0xFFFF) * 10000)) as u32;
```

このアルゴリズム（Daniel Lemire / Wojciech Muła らの SWAR 10 進変換を応用）は、ループと条件分岐を消して **最大 8 桁の整数パースを数サイクル** で完了します。### SSSE3 があれば積和 3 回で変換する

桁の検出までは SWAR のまま、数値への変換だけを SIMD の積和命令に置き換えています。スカラ演算 14 個が積和 3 回になり、`init-prelude` の命令数が約 2% 減りました。SSSE3 のないターゲットでは、上の SWAR 変換を使います。

```rust
let x = _mm_cvtsi64_si128(x as i64);
let x = _mm_maddubs_epi16(x, _mm_set1_epi16(0x010A)); // 2 桁ずつ（最大 99）
let x = _mm_madd_epi16(x, _mm_set1_epi32(0x0001_0064)); // 4 桁ずつ（最大 9999）
let x = _mm_packs_epi32(x, x);
_mm_cvtsi128_si32(_mm_madd_epi16(x, _mm_set1_epi32(0x0001_2710))) as u32
```

### 読み飛ばす数値と、連番の ID

`lam` や `forallE` の `name` フィールドのように検査で使わない整数は、数値化（3 回の乗算）すら省いた `skip_u32_delim` で読み飛ばします。

```rust
#[inline(always)]
fn skip_u32_delim(bytes: &[u8], pos: &mut usize) -> bool {
    let p = *pos;
    if p + 8 <= bytes.len() {
        let w = unsafe { (bytes.as_ptr().add(p) as *const u64).read_unaligned() }.to_le();
        let d = w.wrapping_sub(0x3030_3030_3030_3030);
        let not_digit = (d | d.wrapping_add(0x7676_7676_7676_7676)) & 0x8080_8080_8080_8080;
        let n = (not_digit.trailing_zeros() >> 3) as usize;
        if n == 0 || ((d & 0xFF) == 0 && n > 1) {
            return false; // 空 or 不正な先頭ゼロ "01" を拒否
        }
        if n < 8 {
            *pos = p + n;
            return true;
        }
        // 8 桁超は残りの最大 2 桁だけ確認
    }
    parse_u32_delim(bytes, pos).is_some()
}
```

行末の `ie` は必ず連番なので、数値として読まず、**次に来るはずの ID の文字列と 8 バイト比較**します。次の ID の文字列も、桁上がりまでは 1 回の加算で作れます。

ID が 9 桁（1 億以上）になると 8 バイトに収まりません。以前は `mathlib` の最後の約 1 割が汎用パーサに落ちていました。v0.1.0 では、上位の桁も比べる 2 本目のループに切り替えて最後まで高速経路で読みます。

## 3. AVX2 / SSE2 による改行・JSON 文字列終端スキャン

改行検索（`\n`）および JSON 文字列終端検索（`"`・`\`・制御文字 `< 0x20` のいずれか）は [src/reader/simd.rs](https://github.com/wogikaze/AITP/blob/v0.1.0/src/reader/simd.rs) で AVX2（32 B/iter）→ SSE2（16 B/iter）→ SWAR（8 B/iter）の 3 段フォールバックを実装しています。

```rust
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn find_json_string_end_avx2(bytes: &[u8]) -> Option<usize> {
    use std::arch::x86_64::*;
    let (len, ptr) = (bytes.len(), bytes.as_ptr());
    let mut i = 0usize;
    let quote = _mm256_set1_epi8(b'"' as i8);
    let bslash = _mm256_set1_epi8(b'\\' as i8);
    let ctrl_max = _mm256_set1_epi8(0x1f);
    while i + 32 <= len {
        let v = unsafe { _mm256_loadu_si256(ptr.add(i) as *const __m256i) };
        let eq_q = _mm256_cmpeq_epi8(v, quote);
        let eq_b = _mm256_cmpeq_epi8(v, bslash);
        // 符号なし比較 v <= 0x1f を max_epu8(v, 0x1f) == 0x1f で表現
        let le_ctrl = _mm256_cmpeq_epi8(_mm256_max_epu8(v, ctrl_max), ctrl_max);
        let any = _mm256_or_si256(_mm256_or_si256(eq_q, eq_b), le_ctrl);
        let mask = _mm256_movemask_epi8(any) as u32;
        if mask != 0 {
            return Some(i + mask.trailing_zeros() as usize);
        }
        i += 32;
    }
    find_json_string_end_swar(&bytes[i..]).map(|off| i + off)
}
```

x86-64 AVX2 には符号なしバイト比較 `pcmpgtub` がないため、`_mm256_cmpeq_epi8(_mm256_max_epu8(v, 0x1f), 0x1f)` という 2 命令イディオムで `v <= 0x1f` を正確に判定しています。

## 4. `ScannedDecl::Def` のビットパックと Lean 4.38 での教訓

並列ローダでは宣言メタデータをキャッシュ効率よく保持するため、`Scanned` enum 全体を **24 バイト**（`(u32, u32, Option<Scanned>)` が 32 バイト = キャッシュラインあたり 2 要素）に収めています。

当初、`ScannedDecl::Def` は `lp_meta` の 32 bit に `safety`（2 bit）・`lp_len`（6 bit = 最大 63）・`lp_off`（24 bit）を詰めていました。しかし Lean 4.38 の `Std.Tactic.BVDecide` に **`levelParams` を 64 個持つ `def`** が登場したことで、`lp_len < 64` のチェックが 1 だけ超過し、`std` と `mathlib` 全体が並列ローダから逐次ローダへサイレントフォールバックする事態が起きました。

解決策として、`height`（実際には数千以下、最大でも 30 bit で十分）の上位 2 bit に `safety` を移し、`lp_len` を **12 bit（最大 4,095 個）** へ拡張しました。

```rust
/// 20 バイト（5 × u32）のまま lp_len 上限を 63 → 4,095 に拡張
pub(crate) enum ScannedDecl {
    /// `lp_meta = (lp_len << 20) | lp_off` (lp_len < 4096, lp_off < 1M)
    /// `height_meta = (safety << 30) | height` (`0x3FFF_FFFF` = abbrev)
    Def {
        name: u32,
        ty: u32,
        val: u32,
        lp_meta: u32,
        height_meta: u32,
    },
    // ...
}
```

このわずか 20 行のビット再配置により、`mathlib` が再び並列ローダを通るようになり、**時間 15.82 s → 12.47 s、命令数 351 G → 282 G、最大 RSS 1442 MiB → 875 MiB** という劇的な改善が得られました。フォールバック経路を持つ高速ローダでは、**意図しないフォールバックを回帰テストで検知する**（`parallel_loader_handles_many_def_level_params`）ことが不可欠です。

## 5. 安全性と健全性チェック

高速パースであっても信頼境界は崩しません。

- **前方参照の拒否**: 各 `Const` / `Proj` / 宣言が参照する `ie`・`in`・`il` が自身の位置より前であることをフェーズ 1・2a で厳密検証し、違反があれば即座に `Ok(None)` で安全にフォールバック（または拒否）します。
- **JSON の厳密さ**: 同じキーが 2 回現れるオブジェクトは、読み手によって解釈が分かれるため拒否します。形式 3.2 の公理に未知のキーがある場合も拒否します。高速スキャナは定型から外れた行を受け付けず、`src/reader/json.rs` の一般デコーダに回して判定します。
- **連番厳密検証**: チャンク終了時に `cursor.index() == cursor.end()` と `out.in_cursor == out.in_end` を確認し、飛び番や重複 ID を 100% 検出します。

## 関連ページ

- 次章: [mmap スライディング先読みと解放](/ingestion/mmap-readahead.md)
- Name/Level 解決: [32 シャード Name/Level インターニング](/ingestion/name-level-interning.md)

## 参考文献

1. Geoff Langdale, Daniel Lemire. *Parsing Gigabytes of JSON per Second*. VLDB Journal 28(6), pp. 941–960, 2019 (simdjson). https://arxiv.org/abs/1902.08318
2. Daniel Lemire. *Parsing eight digits at once (SWAR decimal parsing)*. https://lemire.me/blog/2022/01/21/swar-explained-parsing-eight-digits/
3. Wojciech Muła, Daniel Lemire. *SIMD-accelerated string and byte scanning techniques*. http://0x80.pl/notesen/
4. Intel Intrinsics Guide (`_mm256_max_epu8`, `_mm256_cmpeq_epi8`, `_mm256_movemask_epi8`). https://www.intel.com/content/www/us/en/docs/intrinsics-guide/index.html
5. `memchr` crate (Rust SIMD byte search implementation). https://github.com/BurntSushi/memchr
