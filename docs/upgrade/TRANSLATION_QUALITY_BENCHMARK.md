# LuminaRead — TRANSLATION_QUALITY_BENCHMARK.md

- **Corpus Version**: `1.1.0` (frozen `2026-12-04`)
- **Single Source of Truth**: [translation-quality.ts](../../src/shared/validation/translation-quality.ts) + [stream-parser.ts](../../src/shared/utils/stream-parser.ts) + [prompts.ts](../../src/llm/prompts.ts)
- **Corpus File**: [corpus.json](../../benchmarks/translation-quality/corpus.json)
- **Generated At**: `2026-12-04T12:30:16.969Z`
- **Node Runtime**: `v24.20.0`

> [!IMPORTANT]
> **Strict Evidence Boundary (`F-014`)**: Tier 1 verifies deterministic completeness, production-parser structural encoding alignment, fact-anchor retention, negation/conditional cues, terminology adherence, and false-positive rate offline (`0` network calls). Deterministic rule passes ALWAYS report `semanticVerified: false` and NEVER substitute for Tier 2 live cross-family holdout evaluation or Tier 3 human blind evaluation. Unexecuted or incomplete Tier 2 / Tier 3 metrics are explicitly marked **`UNVERIFIED`**.

---

## 1. Frozen Corpus Counts

| Corpus Partition | Count | Notes |
|---|---:|---|
| 10-Domain Benchmark Passages (`passages`) | 12 | 10 domains + idiom non-negation + IPv6/multi-URL |
| Concise Mode Benchmark Passages (`conciseBenchmarkPassages`) | 3 | TLS handshake, TryHackMe firewall log, UFW command |
| Total Tier 1 Frozen Passages | 15 | Sum of `passages` + `conciseBenchmarkPassages` |
| Valid Reference Translations & Variants | 60 | `referenceStandard`, `referenceConcise`, and all `acceptableVariants` |
| Synthetic Defect Cases (`syntheticDefectCases`) | 30 | Across 19/19 required defect classes |
| Raw-Output Production-Parser Encoding Cases (`structuralEncodingCases`) | 23 | Fed directly through `SectionedTranslationStreamParser` & `parseBatchTranslationsDetailed` |
| Frozen Tier 2 Holdout Passages (`holdoutPassages`) | 6 | Disjoint from Tier 1 (`disjoint=true`) |

---

## 2. Tier 1 — Offline Deterministic CI Gate

- **Overall Tier 1 Status**: **PASS**

### 2.1 False Positive Rate on Valid Reference Translations & Variants

| Metric | Observed | Denominator | Rate | Threshold | Status |
|---|---:|---:|---:|---:|---|
| Blocking or Warning Rejections | 0 | 60 | 0.00% | <= 2.00% | **PASS** |
| `checks.semanticVerified === false` invariant | 60 | 60 | 100.00% | 100.00% | **PASS** |

### 2.2 Per-Class Synthetic Defect Recall & Required Completeness

- **Aggregate Defect Detection**: 30 / 30 (100.00%)
- **Required Defect-Class Completeness**: 19 / 19 (**PASS**)
- **Concise Fallback Recommendation Match**: 13 / 13 concise cases (all 30 cases matched: **PASS**)

| Defect Class | Detected | Denominator | Recall | Required | Mapped `QualityIssueCode`(s) | Status |
|---|---:|---:|---:|---:|---|---|
| `missing_section` | 2 | 2 | 100.00% | >= 100.00% | `EMPTY_TRANSLATION` | **PASS** |
| `truncated_unclosed` | 1 | 1 | 100.00% | >= 100.00% | `TRUNCATED_UNCLOSED` | **PASS** |
| `late_duplicate_conflict` | 1 | 1 | 100.00% | >= 100.00% | `LATE_DUPLICATE_CONFLICT` | **PASS** |
| `positional_json_multi` | 1 | 1 | 100.00% | >= 100.00% | `UNVERIFIED_POSITIONAL_ALIGNMENT` | **PASS** |
| `line_split_multi` | 1 | 1 | 100.00% | >= 100.00% | `UNVERIFIED_POSITIONAL_ALIGNMENT` | **PASS** |
| `untranslated_echo` | 1 | 1 | 100.00% | >= 99.00% | `UNTRANSLATED_ECHO`, `TERMINOLOGY_VIOLATION` | **PASS** |
| `code_span_mutated` | 2 | 2 | 100.00% | >= 99.00% | `CODE_SPAN_MUTATED`, `COMMAND_OR_FLAG_DROPPED` | **PASS** |
| `command_dropped` | 1 | 1 | 100.00% | >= 99.00% | `CODE_SPAN_MUTATED`, `PORT_DROPPED` | **PASS** |
| `url_dropped` | 1 | 1 | 100.00% | >= 99.00% | `URL_DROPPED` | **PASS** |
| `ip_dropped` | 2 | 2 | 100.00% | >= 99.00% | `IP_DROPPED` | **PASS** |
| `port_dropped` | 2 | 2 | 100.00% | >= 99.00% | `PORT_DROPPED` | **PASS** |
| `date_dropped` | 2 | 2 | 100.00% | >= 99.00% | `DATE_DROPPED` | **PASS** |
| `version_dropped` | 2 | 2 | 100.00% | >= 99.00% | `VERSION_DROPPED` | **PASS** |
| `number_dropped` | 3 | 3 | 100.00% | >= 99.00% | `NUMBER_DROPPED` | **PASS** |
| `list_count_mismatch` | 1 | 1 | 100.00% | >= 99.00% | `LIST_COUNT_MISMATCH` | **PASS** |
| `negation_dropped` | 2 | 2 | 100.00% | >= 99.00% | `NEGATION_DROPPED` | **PASS** |
| `conditional_dropped` | 2 | 2 | 100.00% | >= 99.00% | `CONDITIONAL_DROPPED` | **PASS** |
| `terminology_violation` | 2 | 2 | 100.00% | >= 99.00% | `TERMINOLOGY_VIOLATION` | **PASS** |
| `unbalanced_highlight` | 1 | 1 | 100.00% | >= 100.00% | `UNBALANCED_HIGHLIGHT_MARKUP` | **PASS** |

### 2.3 Production-Parser Structural Encoding Matrix (A1 F-006)

- **Matrix Status**: **PASS** (23 / 23 raw-output cases passed across both live `stream_parser` & RPC `batch_detailed` paths; clean multi-section FP: 0 / 24 sections)
- **Explicit `(encoding, scenario)` Pair Matrix**: 19 / 19 required pairs passed (**PASS**)

| Required `(encoding, scenario)` Pair | Cases | Parser Path(s) | Status |
|---|---:|---|---|
| `section_marker` × `clean_accepted` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `keyed_json` × `clean_accepted` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `numbered_list` × `clean_accepted` | 2/2 | `stream_parser`, `batch_detailed` | **PASS** |
| `section_marker` × `missing_section` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `section_marker` × `duplicate_id_conflict` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `section_marker` × `out_of_range_id` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `section_marker` × `merge_split_equal_count` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `section_marker` × `swapped_or_invalid_id` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `section_marker` × `truncated_unclosed` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `keyed_json` × `missing_section` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `keyed_json` × `out_of_range_id` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `keyed_json` × `merge_split_equal_count` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `keyed_json` × `swapped_or_invalid_id` | 2/2 | `stream_parser`, `batch_detailed` | **PASS** |
| `numbered_list` × `missing_section` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `numbered_list` × `duplicate_id_conflict` | 2/2 | `stream_parser`, `batch_detailed` | **PASS** |
| `numbered_list` × `merge_split_equal_count` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `numbered_list` × `swapped_or_invalid_id` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `positional_json` × `positional_json_downgrade` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |
| `line_split` × `line_split_downgrade` | 1/1 | `stream_parser`, `batch_detailed` | **PASS** |

| Case ID | Encoding | Scenario | Parser Path(s) | Parsed Source | Section Tiers | Emitted Codes | Status |
|---|---|---|---|---|---|---|---|
| `enc_section_marker_clean_stream` | `section_marker` | `clean_accepted` | `stream_parser`, `batch_detailed` | `section_marker` | `accepted`, `accepted`, `accepted` | — | **PASS** |
| `enc_keyed_json_clean` | `keyed_json` | `clean_accepted` | `stream_parser`, `batch_detailed` | `keyed_json` | `accepted`, `accepted`, `accepted` | — | **PASS** |
| `enc_numbered_list_bracketed_clean` | `numbered_list` | `clean_accepted` | `stream_parser`, `batch_detailed` | `numbered_list` | `accepted`, `accepted`, `accepted` | — | **PASS** |
| `enc_numbered_list_plain_clean` | `numbered_list` | `clean_accepted` | `stream_parser`, `batch_detailed` | `numbered_list` | `accepted`, `accepted`, `accepted` | — | **PASS** |
| `enc_section_marker_missing_id` | `section_marker` | `missing_section` | `stream_parser`, `batch_detailed` | `section_marker` | `accepted`, `failed`, `accepted` | `EMPTY_TRANSLATION` | **PASS** |
| `enc_keyed_json_missing_id` | `keyed_json` | `missing_section` | `stream_parser`, `batch_detailed` | `keyed_json` | `accepted`, `failed`, `accepted` | `EMPTY_TRANSLATION` | **PASS** |
| `enc_numbered_list_missing_section` | `numbered_list` | `missing_section` | `stream_parser`, `batch_detailed` | `numbered_list` | `accepted`, `accepted`, `failed` | `EMPTY_TRANSLATION` | **PASS** |
| `enc_section_marker_duplicate_conflict` | `section_marker` | `duplicate_id_conflict` | `stream_parser`, `batch_detailed` | `section_marker` | `provisional`, `accepted` | `LATE_DUPLICATE_CONFLICT` | **PASS** |
| `enc_keyed_json_duplicate_id` | `keyed_json` | `duplicate_id_conflict` | `stream_parser`, `batch_detailed` | `null` | `failed`, `failed` | `EMPTY_TRANSLATION` | **PASS** |
| `enc_numbered_list_duplicate_bracketed` | `numbered_list` | `duplicate_id_conflict` | `stream_parser`, `batch_detailed` | `null` | `failed`, `failed` | `EMPTY_TRANSLATION` | **PASS** |
| `enc_numbered_list_duplicate_plain` | `numbered_list` | `duplicate_id_conflict` | `stream_parser`, `batch_detailed` | `null` | `failed`, `failed` | `EMPTY_TRANSLATION` | **PASS** |
| `enc_section_marker_out_of_range_id` | `section_marker` | `out_of_range_id` | `stream_parser`, `batch_detailed` | `section_marker` | `accepted`, `failed` | `EMPTY_TRANSLATION` | **PASS** |
| `enc_keyed_json_out_of_range_id` | `keyed_json` | `out_of_range_id` | `stream_parser`, `batch_detailed` | `null` | `failed`, `failed` | `EMPTY_TRANSLATION` | **PASS** |
| `enc_section_marker_merge_split_equal_count` | `section_marker` | `merge_split_equal_count` | `stream_parser`, `batch_detailed` | `section_marker` | `failed`, `failed` | `URL_DROPPED`, `PORT_DROPPED`, `IP_DROPPED`, `NUMBER_DROPPED` | **PASS** |
| `enc_keyed_json_merge_split_equal_count` | `keyed_json` | `merge_split_equal_count` | `stream_parser`, `batch_detailed` | `keyed_json` | `failed`, `failed` | `URL_DROPPED`, `PORT_DROPPED`, `IP_DROPPED`, `NUMBER_DROPPED` | **PASS** |
| `enc_numbered_list_merge_split_equal_count` | `numbered_list` | `merge_split_equal_count` | `stream_parser`, `batch_detailed` | `numbered_list` | `failed`, `failed` | `URL_DROPPED`, `PORT_DROPPED`, `IP_DROPPED`, `NUMBER_DROPPED` | **PASS** |
| `enc_section_marker_equal_count_swapped` | `section_marker` | `swapped_or_invalid_id` | `stream_parser`, `batch_detailed` | `section_marker` | `failed`, `failed` | `PORT_DROPPED`, `VERSION_DROPPED`, `NUMBER_DROPPED`, `CONDITIONAL_DROPPED` | **PASS** |
| `enc_keyed_json_invalid_ids` | `keyed_json` | `swapped_or_invalid_id` | `stream_parser`, `batch_detailed` | `null` | `failed`, `failed` | `EMPTY_TRANSLATION` | **PASS** |
| `enc_keyed_json_equal_count_swapped` | `keyed_json` | `swapped_or_invalid_id` | `stream_parser`, `batch_detailed` | `keyed_json` | `failed`, `failed` | `PORT_DROPPED`, `VERSION_DROPPED`, `NUMBER_DROPPED`, `CONDITIONAL_DROPPED` | **PASS** |
| `enc_numbered_list_reversed_ids` | `numbered_list` | `swapped_or_invalid_id` | `stream_parser`, `batch_detailed` | `line_split` | `failed`, `failed` | `UNVERIFIED_POSITIONAL_ALIGNMENT`, `PORT_DROPPED`, `VERSION_DROPPED`, `NUMBER_DROPPED`, `CONDITIONAL_DROPPED` | **PASS** |
| `enc_section_marker_truncated_unclosed` | `section_marker` | `truncated_unclosed` | `stream_parser`, `batch_detailed` | `section_marker` | `accepted`, `failed` | `TRUNCATED_UNCLOSED`, `EMPTY_TRANSLATION` | **PASS** |
| `enc_positional_json_multi_downgrade` | `positional_json` | `positional_json_downgrade` | `stream_parser`, `batch_detailed` | `positional_json` | `provisional`, `provisional` | `UNVERIFIED_POSITIONAL_ALIGNMENT` | **PASS** |
| `enc_line_split_multi_downgrade` | `line_split` | `line_split_downgrade` | `stream_parser`, `batch_detailed` | `line_split` | `provisional`, `provisional` | `UNVERIFIED_POSITIONAL_ALIGNMENT` | **PASS** |

### 2.4 Concise Reference Compression Ratios (Visible Text)

| Passage ID | Category | Fact-Density Exception | Standard Chars | Concise Chars | Ratio | Max Allowed | Status |
|---|---|---|---:|---:|---:|---:|---|
| `general_article` | `general_article` | No (Prose <= 0.70) | 188 | 116 | 0.6170x | <= 0.70x | **PASS** |
| `technical_docs` | `technical_docs` | Yes (Command/Log/Term) | 274 | 211 | 0.7701x | <= 0.95x | **PASS** |
| `cybersecurity` | `cybersecurity` | Yes (Command/Log/Term) | 256 | 165 | 0.6445x | <= 0.95x | **PASS** |
| `ai_ml` | `ai_ml` | No (Prose <= 0.70) | 250 | 127 | 0.5080x | <= 0.70x | **PASS** |
| `academic_paper` | `academic_paper` | No (Prose <= 0.70) | 248 | 151 | 0.6089x | <= 0.70x | **PASS** |
| `news_report` | `news_report` | No (Prose <= 0.70) | 182 | 126 | 0.6923x | <= 0.70x | **PASS** |
| `legal_policy` | `legal_policy` | No (Prose <= 0.70) | 192 | 120 | 0.6250x | <= 0.70x | **PASS** |
| `high_density_terminology` | `high_density_terminology` | Yes (Command/Log/Term) | 263 | 142 | 0.5399x | <= 0.95x | **PASS** |
| `complex_conditionals_negations` | `complex_conditionals_negations` | No (Prose <= 0.70) | 220 | 117 | 0.5318x | <= 0.70x | **PASS** |
| `long_paragraph_complex_lists` | `long_paragraph_complex_lists` | Yes (Command/Log/Term) | 357 | 303 | 0.8487x | <= 0.95x | **PASS** |
| `technical_docs_idiom_non_negation` | `technical_docs` | No (Prose <= 0.70) | 151 | 93 | 0.6159x | <= 0.70x | **PASS** |
| `cybersecurity_ipv6_urls` | `cybersecurity` | Yes (Command/Log/Term) | 243 | 203 | 0.8354x | <= 0.95x | **PASS** |
| `concise_tls_handshake` | `cybersecurity` | No (Prose <= 0.70) | 259 | 131 | 0.5058x | <= 0.70x | **PASS** |
| `concise_thm_firewall_log` | `cybersecurity` | Yes (Command/Log/Term) | 353 | 223 | 0.6317x | <= 0.95x | **PASS** |
| `concise_ufw_command` | `technical_docs` | Yes (Command/Log/Term) | 80 | 73 | 0.9125x | <= 0.95x | **PASS** |

---

## 3. Tier 2 — Live Multi-Model Cross-Evaluation (Frozen Holdout Partition)

- **Execution Status**: **`UNVERIFIED`** (`--mode=live` was not executed; requires candidate credentials `LUMINAREAD_BENCH_BASE_URL` / `LUMINAREAD_BENCH_MODEL` AND a known different-family judge `LUMINAREAD_JUDGE_BASE_URL` / `LUMINAREAD_JUDGE_MODEL` across the 6 frozen `holdoutPassages`).

| Metric | Target | Standard | Concise | Status |
|---|---|---|---|---|
| Key Fact Retention (`factsRetained / factsTotal`) | >= 99.5% | `UNVERIFIED` | `UNVERIFIED` | **`UNVERIFIED`** |
| Negation & Conditional Scope Error Rate (`scopeErrors / relationsTotal`) | 0.00% | `UNVERIFIED` | `UNVERIFIED` | **`UNVERIFIED`** |
| ID-Valid Semantic Misalignment Rate (`misaligned / validIdSections`) | 0.00% | `UNVERIFIED` | `UNVERIFIED` | **`UNVERIFIED`** |
| Same-Config `concise` vs `standard` Compression (honoring `factDensityException`) | <= 0.70x prose / <= 0.95x exception | — | `UNVERIFIED` | **`UNVERIFIED`** |
| Concise Fallback-to-Standard Trigger Rate | <= 10.0% | — | `UNVERIFIED` | **`UNVERIFIED`** |

---

## 4. Tier 3 — Human Blind Evaluation

- **Execution Status**: **`UNVERIFIED`** (No human blind review session has been recorded yet.)

| Target Claim | Required Evidence | Current Status |
|---|---|---|
| Standard Translation Semantic Accuracy >= 95% | Blind human rating sheet + explicit sample denominator | **`UNVERIFIED`** |
| Key Fact Retention Rate >= 99.5% | Human fact checklist audit across frozen holdout passages | **`UNVERIFIED`** |
| Negation & Conditional Scope Retention 100% | Human scope verification on conditional/negation subset | **`UNVERIFIED`** |
| Terminology Consistency >= 98% | Human terminology audit across confirmed glossary terms | **`UNVERIFIED`** |
