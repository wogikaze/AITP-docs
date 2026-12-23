---
title: 参考文献・関連プロジェクト一覧
description: AITP の設計・最適化・健全性検証の土台となっている論文、マニュアル、関連 Lean 4 カーネル実装、システムプログラミング文献の総覧。
---

# 参考文献・関連プロジェクト一覧

本 Wiki の各章で引用した一次文献・論文・公式ドキュメント・関連プロジェクトをテーマ別に整理します。

## 1. Lean 4 と依存型理論・カーネル仕様

1. **Leonardo de Moura, Sebastian Ullrich.** *The Lean 4 Theorem Prover and Programming Language*. CADE-28, LNCS 12699, pp. 625–635, 2021.  
   https://lean-lang.org/papers/lean4.pdf
2. **Mario Carneiro.** *The Type Theory of Lean*. Master's Thesis, Carnegie Mellon University, 2019.  
   https://github.com/digama0/lean-type-theory/releases
3. **Mario Carneiro.** *Lean4Lean: Towards a Verified Typechecker for Lean, in Lean*. IJCAR 2024 / arXiv:2403.14064.  
   https://arxiv.org/abs/2403.14064
4. **Lean 4 Official Kernel Source (`src/kernel/`).** (`expr.h`, `type_checker.cpp`, `inductive.cpp`, `quot.cpp`)  
   https://github.com/leanprover/lean4/tree/master/src/kernel
5. **Lean 4 Kernel Logic Renovation (Lean 4.38).**  
   - Issue #14977 (kernel logic renovation overview): https://github.com/leanprover/lean4/issues/14977  
   - PR #16595 (export format 3.2.0 per-inductive feature flags): https://github.com/leanprover/lean4/pull/16595  
   - PR #16917 (`ByteArray` literals in the kernel): https://github.com/leanprover/lean4/pull/16917
6. **`lean4export` — Lean 4 Environment Exporter (NDJSON 3.1 / 3.2).**  
   https://github.com/leanprover/lean4export

## 2. Lean Kernel Arena と独立カーネル実装群

7. **Lean Kernel Arena (Benchmark Suite & Live Leaderboard).**  
   - Live Site: https://arena.lean-lang.org/  
   - Repository: https://github.com/leanprover/lean-kernel-arena
8. **AITP (本 Wiki の解説対象、Rust 製独立カーネル).**  
   https://github.com/wogikaze/AITP （[v0.1.0](https://github.com/wogikaze/AITP/releases/tag/v0.1.0)）
9. **Gruszka (Rust NbE + Hash-Consing + Susz カーネル).**  
   https://github.com/jasisz/gruszka
10. **Pestka (Aver→Rust 置換ベース最適化カーネル).**  
    https://github.com/jasisz/pestka
11. **Kefir (Rust ストリーミング省メモリカーネル).**  
    https://github.com/dmitrykorolev/kefir
12. **Susz (Lean 4 エクスポートのコンパクトバイナリ形式).**  
    https://github.com/jasisz/susz
13. **con-leche (ZFC モデルに基づく形式検証済み Lean 4 カーネル).**  
    https://github.com/leanprover/con-leche
14. **nano-lean (Rust 並列ハッシュコンシングカーネル).**  
    https://github.com/sdiehl/nano-lean
15. **leck-kernel (Rust ハッシュコンシングカーネル。`hc` の着想元).**  
    https://github.com/Goldbach-Proofs/leck
16. **Hyperlean (派生規則の着想元).**  
    https://github.com/seanyang0813/hyperlean
17. **slean.**  
    https://github.com/vjeux/slean
18. **rpylean.**  
    https://github.com/Julian/rpylean
19. **Diesis.**  
    https://github.com/michaelreaton/Diesis

## 3. ハッシュコンシング・簡約機械・GC・型検査アルゴリズム

20. **Jean-Christophe Filliâtre, Sylvain Conchon.** *Type-Safe Modular Hash-Consing*. ACM SIGPLAN Workshop on ML, 2006.  
    https://usr.lmf.cnrs.fr/~jcf/publis/hash-consing2.pdf
21. **Benjamin Grégoire, Xavier Leroy.** *A Compiled Implementation of Strong Reduction*. ICFP 2002.  
    https://xavierleroy.org/publi/strong-reduction.pdf
22. **Xavier Leroy.** *The ZINC Experiment: An Economical Implementation of the ML Language*. INRIA Technical Report 117, 1990.  
    https://inria.hal.science/inria-00070049
23. **C. J. Cheney.** *A Nonrecursive List Compacting Algorithm*. Communications of the ACM 13(11), pp. 677–678, 1970.  
    https://dl.acm.org/doi/10.1145/362790.362798
24. **Henry Lieberman, Carl Hewitt.** *A Real-Time Garbage Collector Based on the Lifetimes of Objects*. CACM 26(6), 1983.  
    https://dl.acm.org/doi/10.1145/358141.358147
25. **András Kovács.** *elaboration-zoo* (Dependent type checker / NbE / closure benchmarks).  
    https://github.com/AndrasKovacs/elaboration-zoo

## 4. 簡潔データ構造（Rank/Select）・データ指向設計

26. **Guy Jacobson.** *Space-efficient Static Trees and Graphs*. FOCS 1989.  
    https://ieeexplore.ieee.org/document/63533
27. **Gonzalo Navarro.** *Compact Data Structures: A Practical Approach*. Cambridge University Press, 2016.  
    https://users.dcc.uchile.cl/~gnavarro/CDSbook/
28. **Sebastiano Vigna.** *Broadword Implementation of Rank/Select Queries*. WEA 2008.  
    https://vigna.di.unimi.it/ftp/papers/Broadword.pdf
29. **Richard Fabian.** *Data-Oriented Design: Software Engineering for Limited Resources and Short Schedules*. 2018.  
    https://www.dataorienteddesign.com/dodbook/
30. **Ulrich Drepper.** *What Every Programmer Should Know About Memory*. Red Hat, 2007.  
    https://people.freebsd.org/~lstewart/articles/cpumemory.pdf

## 5. SIMD / SWAR 高速パース・インターニング

31. **Geoff Langdale, Daniel Lemire.** *Parsing Gigabytes of JSON per Second* (`simdjson`). VLDB Journal 28(6), 2019.  
    https://arxiv.org/abs/1902.08318
32. **Daniel Lemire.** *SWAR Explained: Parsing Eight Digits*. 2022.  
    https://lemire.me/blog/2022/01/21/swar-explained-parsing-eight-digits/
33. **Wojciech Muła.** *SIMD Algorithms Notes*.  
    http://0x80.pl/notesen/
34. **Aleksey Kladov (matklad).** *Fast and Simple Rust Interner*. 2020.  
    https://matklad.github.io/2020/03/22/fast-simple-rust-interner.html
35. **Intel Intrinsics Guide.**  
    https://www.intel.com/content/www/us/en/docs/intrinsics-guide/index.html

## 6. Linux 仮想記憶・アロケータ・並列実行

36. **Mel Gorman.** *Understanding the Linux Virtual Memory Manager*. Prentice Hall, 2004.  
    https://www.kernel.org/doc/gorman/
37. **Linux Man-Pages Project:** `mmap(2)`, `madvise(2)`, `open(2)` (`O_TMPFILE`), `fallocate(2)`, `mincore(2)`, `prctl(2)`, `mallopt(3)`.  
    https://man7.org/linux/man-pages/
38. **Daan Leijen, Benjamin Zorn, Leonardo de Moura.** *Mimalloc: Free List Sharding in Action*. APLAS 2019.  
    https://www.microsoft.com/en-us/research/publication/mimalloc-free-list-sharding-in-action/
39. **Robert D. Blumofe, Charles E. Leiserson.** *Scheduling Multithreaded Computations by Work Stealing*. JACM 46(5), 1999.  
    https://dl.acm.org/doi/10.1145/324133.324234
40. **Mara Bos.** *Rust Atomics and Locks: Low-Level Concurrency in Practice*. O'Reilly, 2023.  
    https://marabos.nl/atomics/

## 7. PGO・ELF リンク最適化・ベンチマーク手法

41. **The Rust Performance Book** (Nicholas Nethercote).  
    https://nnethercote.github.io/perf-book/
42. **rustc Book — Profile-Guided Optimization.**  
    https://doc.rust-lang.org/rustc/profile-guided-optimization.html
43. **Fangrui Song (MaskRay).** *Stack Unwinding, `.eh_frame`, and `PT_GNU_EH_FRAME`*.  
    https://maskray.me/blog/2020-11-08-stack-unwinding
44. **Brendan Gregg.** *Systems Performance: Enterprise and the Cloud* (2nd ed.). Addison-Wesley, 2020.  
    https://www.brendangregg.com/systems-performance-2nd-edition-book.html
45. **Tomas Kalibera, Richard Jones.** *Rigorous Benchmarking in Reasonable Time*. ISMM 2013.  
    https://doi.org/10.1145/2464157.2464160
