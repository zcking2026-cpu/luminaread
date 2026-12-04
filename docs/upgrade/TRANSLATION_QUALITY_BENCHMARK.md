# LuminaRead — TRANSLATION_QUALITY_BENCHMARK.md

- **Corpus Version**: `1.0.0` (frozen `2026-12-04`)
- **Single Source of Truth**: [translation-quality.ts](../../src/shared/validation/translation-quality.ts)
- **Corpus File**: [corpus.json](../../benchmarks/translation-quality/corpus.json)
- **Generated At**: `2026-12-04T07:25:03.285Z`
- **Node Runtime**: `v24.20.0`

> [!IMPORTANT]
> **Strict Evidence Boundary (`F-014`)**: Tier 1 verifies deterministic completeness, alignment, fact-anchor retention, negation/conditional cues, terminology adherence, and false-positive rate offline (`0` network calls). Deterministic rule passes ALWAYS report `semanticVerified: false` and NEVER substitute for Tier 2 live multi-model evaluation or Tier 3 human blind evaluation. Unexecuted Tier 2 / Tier 3 metrics are explicitly marked **`UNVERIFIED`**. 

---

## 1. Frozen Corpus Counts

| Corpus Partition | Count | Notes |
|---|---:|---|
| 10-Domain Benchmark Passages (`passages`) | 12 | 10 domains + idiom non-negation + IPv6/multi-URL |
| Concise Mode Benchmark Passages (`conciseBenchmarkPassages`) | 3 | TLS handshake, TryHackMe firewall log, UFW command |
| Total Frozen Passages | 15 | Sum of `passages` + `conciseBenchmarkPassages` |
| Valid Reference Translations & Variants | 60 | `referenceStandard`, `referenceConcise`, and all `acceptableVariants` |
| Synthetic Defect Cases (`syntheticDefectCases`) | 30 | Across 19 defect classes |

---

## 2. Tier 1 — Offline Deterministic CI Gate

- **Overall Tier 1 Status**: **PASS**

### 2.1 False Positive Rate on Valid Reference Translations & Variants

| Metric | Observed | Denominator | Rate | Threshold | Status |
|---|---:|---:|---:|---:|---|
| Blocking or Warning Rejections | 0 | 60 | 0.00% | <= 2.00% | **PASS** |
| `checks.semanticVerified === false` invariant | 60 | 60 | 100.00% | 100.00% | **PASS** |

### 2.2 Per-Class Synthetic Defect Recall

- **Aggregate Defect Detection**: 30 / 30 (100.00%)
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

> [!NOTE]
> `unbalanced_highlight` emits `UNBALANCED_HIGHLIGHT_MARKUP` with `severity: 'warning'` and `status: 'potential_ambiguity'` (allowing `inline-markup.ts` to strip orphaned `[[hl]]` delimiters cleanly without dropping valid prose), whereas all other 18 defect classes (29/29 cases) emit `blocking` errors with `accepted: false`.

### 2.3 Concise Reference Compression Ratios (Visible Text)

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

## 3. Tier 2 — Live Multi-Model Cross-Evaluation

- **Execution Status**: **`UNVERIFIED`** (`--mode=live` was not executed; requires `LUMINAREAD_BENCH_BASE_URL` and `LUMINAREAD_BENCH_MODEL`).

| Metric | Target | Measured Value | Status |
|---|---|---|---|
| Live Model Output Key Fact Retention | >= 99.5% | `UNVERIFIED` | **`UNVERIFIED`** |
| Same-Model `concise` vs `standard` Compression (Prose) | <= 0.70x (honoring high-density exceptions) | `UNVERIFIED` | **`UNVERIFIED`** |
| Concise Fallback-to-Standard Trigger Rate | <= 10.0% | `UNVERIFIED` | **`UNVERIFIED`** |
| Independent Non-Same-Family Judge Semantic Score | >= 95.0% | `UNVERIFIED` | **`UNVERIFIED`** |
| ID-Valid Semantic Misalignment & Scope Error Rate | Measured with denominator | `UNVERIFIED` | **`UNVERIFIED`** |

---

## 4. Tier 3 — Human Blind Evaluation

- **Execution Status**: **`UNVERIFIED`** (No human blind review session has been recorded yet.)

| Target Claim | Required Evidence | Current Status |
|---|---|---|
| Standard Translation Semantic Accuracy >= 95% | Blind human rating sheet + explicit sample denominator | **`UNVERIFIED`** |
| Key Fact Retention Rate >= 99.5% | Human fact checklist audit across frozen passages | **`UNVERIFIED`** |
| Negation & Conditional Scope Retention 100% | Human scope verification on conditional/negation subset | **`UNVERIFIED`** |
| Terminology Consistency >= 98% | Human terminology audit across confirmed glossary terms | **`UNVERIFIED`** |
