# Changelog — v2.5.2 (Final Consolidated Release)

## Architecture & Scope
- Removed redundant standalone ablation CLI (`scripts/run-ablation.ts` / `ablation-cli.ts`); kept lightweight `src/rsi/ablation-runner.ts` library and refocused on seamless natural-language cross-host usage across **DSH, Codex, and Antigravity**.

## Cross-Host Natural-Language MCP Bridge (New in v2.5.2)
- **Env Var Support**: `src/mcp-server-cli.ts` now honors `EVOLUTION_STORAGE_ROOT`, `EVOLUTION_WORKSPACE`, `EVOLUTION_STORAGE_BACKEND`, and `EVOLUTION_MCP_WRITABLE`.
- **Workspace Hash Parity**: Normalizes `--workspace` (including `"."`) and host `cwd` with `path.resolve()` so DSH, Codex, and Antigravity always derive the exact same `workspace:<24hex>` scope (added `--all-workspaces` for explicit global search).
- **Auto SQLite WAL / File Detection**: `src/mcp-server.ts` automatically detects `<storageRoot>/evolution.db` (`--backend auto|file|sqlite`) and closes SQLite handles cleanly after every tool call.
- **Natural-Language Guidance & Optional G1-Gated Writes**: Sends MCP `instructions` for seamless natural-language memory usage, and optionally exposes `evolution_record` (`--writable` / `EVOLUTION_MCP_WRITABLE=true`) backed by the exact same G1 `verifyEvidenceRefs` gate, polarity-aware `findDuplicate()`, and audit log as DSH.
- Updated `docs/hosts.md` with copy-paste configurations for DSH, Codex, and Antigravity.

## Core Hardening Included (v2.5.1 Consolidated)
- **SQLite WAL + `BEGIN IMMEDIATE` Atomic RMW**: Eliminates multi-process `SQLITE_BUSY` and lost RSI ticks (verified 0/400 lost under 16-way contention).
- **Cross-Process File Lock & Atomic Scoped RSI State**: `ScopedRsiStateStore.update()` + jittered backoff + 15s stale-lock reaping + `.corrupt-<ts>` quarantine.
- **Persistent Daily Budget Circuit Breaker**: `PersistentBudgetGuard` with atomic `tryReserve`/`commitReservation`/`releaseReservation`, CJK token estimation, NaN/negative guards, and strict Fail-Closed corruption handling.
- **Clause-Aware Polarity Conflict Engine**: Fixes 6 fuzz-reproduced bugs in `src/dedup.ts` + `src/dedup-polarity.ts` (preserves complementary conditional rules, handles trailing `if`, Chinese compounds, and double-negation parity).
- **ANSI-Safe Score Parser & Monotonic RSI Best-Quality**: `stripAnsi()` in `src/rsi/score-parser.ts` and monotonic `computeNextRsiState()` + full `experimentId` propagation in `src/rsi/loop.ts`.
