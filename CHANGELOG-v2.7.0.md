# Changelog — v2.7.0

## Overview

`v2.7.0` builds on the v2.6.0 safety invariants (R01–R30 + post-audit hardening) and delivers four coordinated upgrades across **evaluation fidelity**, **scoped retrieval & cross-host MCP parity**, **non-stationary RSI search & real-token budgeting**, and **storage abstraction & CI engineering**.

---

## 1. Evaluation & Judge Reliability (`src/g2-llm-judge.ts`, `src/g2-eval.ts`, `src/rsi/evaluator.ts`)

- **Position-Swap Pairwise Judge**: Added `judgePairwiseSkillUsefulness()` running both `(A=candidate, B=baseline)` and `(A=baseline, B=candidate)` comparisons to neutralize LLM position bias, returning `{ candidateScore, baselineScore, margin, consistent }`.
- **LRU Judge Score Cache**: Added `JudgeScoreCache` and `createCachedJudge()` (wired into `makeBudgetedJudge` in `src/index.ts`) keyed by SHA-256 of `(taskQuery, guidance)` to avoid duplicate LLM judge calls and budget spend on repeated evaluations.
- **Effect-Size Tolerance (`minEffectSize`)**: Extended `decideVerdict()` in `src/g2-eval.ts` with optional `minEffectSize` (default `0`, backward-compatible) so minor LLM sampling jitter within `[-minEffectSize, +minEffectSize]` counts as parity rather than triggering false tombstones.
- **L1 ESM & JSX Smoke Hardening**: Updated `smokeCheck()` in `src/rsi/evaluator.ts` to write ESM payloads (`import`/`export`) as `candidate.mjs` (preventing Node 22 `node --check` from silently passing broken ESM `.js` files) and to route real JSX payloads (`.tsx`/`.jsx` with JSX tags) through `tsc --noEmit --jsx=preserve`.

## 2. Scoped Vector Retrieval & Full MCP Bridge (`src/vector-index.ts`, `src/mcp-server.ts`, `src/index.ts`)

- **Workspace-Scoped Binary VectorIndex**:
  - `VectorIndex.embedDoc()` and `searchWithVector()` now track and filter by `experimentId`, preventing multi-project vectors from crowding out the active workspace's top-K slots.
  - Upgraded persistence to compact `Float32Array` binary storage (`vectors.f32.bin` + `vectors.json` v2 manifest, ~4x smaller than float64 JSON) with transparent backward-compatible loading of legacy v1 `vectors.json`.
- **Full Cross-Host MCP Lifecycle**:
  - Added revision-aware in-memory BM25 caching (`getCachedMcpRecall`) backed by `store.getRevision()`.
  - Added `computeFactStaleness` annotations to `evolution_search` and `evolution_recall_facts` when bound to a workspace.
  - Added `evolution_audit` (read-only evidence health report), plus `--writable`-gated `evolution_forget` and `evolution_promote` (enforcing ≥3 active workspace facts).
  - Updated `evolution_metrics` to report live daily `budgetLedger` consumption and remaining allowance directly from `PersistentBudgetGuard`.

## 3. Non-Stationary Search & Real Token Accounting (`src/rsi/bandit.ts`, `src/rsi/state-scope.ts`, `src/reflector.ts`, `src/index.ts`)

- **Discounted UCB & Contextual Bandit**: Upgraded `ucb1Update()` to support exponential discounting (`discount ∈ (0, 1]`) for non-stationary reward distributions, and added `selectContextualStrategy()` / `updateContextualBandit()` routing by `(targetKind, failureClass)` with cold-start fallback to global arms.
- **Real Token Usage Settlement**: Added `extractSubagentTokenUsage()` and wired real `usage` reporting through `judgeSkillUsefulnessWithUsage()`, `Reflector.onTurn({ onUsage })`, and `PersistentBudgetGuard` settlements (falling back to token estimation only when host runtimes omit `usage`).

## 4. Architecture & CI Infrastructure (`src/store-interface.ts`, `src/sqlite-store.ts`, `.github/workflows/ci.yml`, `tests/`)

- **Explicit `IEvolutionStore` Contract**: Extracted `src/store-interface.ts` unifying `EvolutionStore` and `SqliteStore`, eliminating unsafe type casts in `src/mcp-server.ts` and `reconcileTombstonedSkillFiles()`.
- **SQLite Filter Pushdown**: Added `SqliteStore.listSkillsByStatus(status, experimentId?)` using SQLite `json_extract` pushdown and wired it into startup tombstoned-skill reconciliation.
- **GitHub Actions CI & Test Stability**: Added `.github/workflows/ci.yml` running `npm run check` on `ubuntu-latest` and `macos-latest` (Node 22), hardened `tests/fix-regression.test.ts` I/O timeout, and added `tests/v270-release.test.ts`.
