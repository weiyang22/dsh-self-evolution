/**
 * Self-modify gate — the L4 safety check.
 *
 * Every code-touching modification proposed by the agent must pass through
 * `SelfModifyGate.guard()` before `tool-cordis` will run it. The gate:
 *   1. Resolves the path through `checkProtectedPath` (DSH-style).
 *   2. Confirms at least one `evidence_refs` is attached.
 *   3. Emits an EvolutionModification record (status: "proposed" or "rejected")
 *      via the store, so the audit log records the gate's decision.
 *
 * The actual `cordis_define` / `cordis_run` orchestration lives in the
 * companion `tool-cordis` DSH package and is wired through `ctx.dynamic`
 * / `ctx.dynamicCordisRunner`. This module only owns the policy.
 */
import {
  DEFAULT_PROTECTED_GLOBS,
  checkProtectedPath,
  safeRelativePath,
} from "./security.js";
import type { EvolutionModification } from "./types.js";
import type { EvolutionStore } from "./store.js";

export interface SelfModifyConfig {
  protectedGlobs: readonly string[];
  /** Whether tool-cordis is available. When false, the gate logs only. */
  dynamicCordisAvailable: boolean;
}

export const DEFAULT_SELF_MODIFY_CONFIG: SelfModifyConfig = {
  protectedGlobs: DEFAULT_PROTECTED_GLOBS,
  dynamicCordisAvailable: false,
};

export interface SelfModifyInput {
  targetPath: string;
  proposedChange: string;
  source: string;
  sourceUri?: string;
  evidenceRefs: import("./types.js").EvidenceRef[];
  experimentId?: string;
}

export interface GuardResult {
  decision: "allow" | "deny";
  reason: string;
  matchedGlobs: string[];
  modification?: EvolutionModification;
}

export class SelfModifyGate {
  constructor(
    private readonly store: EvolutionStore,
    private readonly config: SelfModifyConfig = DEFAULT_SELF_MODIFY_CONFIG,
  ) {}

  /** Pure policy check — no I/O. */
  policy(input: SelfModifyInput): GuardResult {
    let safe: string;
    try {
      safe = safeRelativePath(input.targetPath);
    } catch (err) {
      return {
        decision: "deny",
        reason: `path error: ${(err as Error).message}`,
        matchedGlobs: [],
      };
    }
    const check = checkProtectedPath(safe, this.config.protectedGlobs);
    if (!check.allowed) {
      return {
        decision: "deny",
        reason: check.reason ?? "protected-path match",
        matchedGlobs: check.matchedGlobs,
      };
    }
    if (!input.evidenceRefs.length) {
      return {
        decision: "deny",
        reason:
          "modification requires at least one evidence_ref (DSH protocol)",
        matchedGlobs: [],
      };
    }
    if (input.proposedChange.length === 0) {
      return {
        decision: "deny",
        reason: "proposed_change is empty",
        matchedGlobs: [],
      };
    }
    return {
      decision: "allow",
      reason: "policy checks passed",
      matchedGlobs: [],
    };
  }

  /**
   * Run the full gate: policy check + persist the decision (proposed or
   * rejected). When `dynamicCordisAvailable` is false, the gate refuses
   * silently with a clear reason — callers must opt into the dynamic
   * toolset explicitly.
   */
  async guard(input: SelfModifyInput): Promise<GuardResult> {
    if (!this.config.dynamicCordisAvailable) {
      const reason =
        "self-modify disabled: enableSelfModify is false for this profile";
      const modification = await this.store.putModification({
        ...input,
        status: "rejected",
        protectedPathCheck: {
          allowed: false,
          matchedGlobs: [],
          reason,
        },
      });
      return {
        decision: "deny",
        reason,
        matchedGlobs: [],
        modification,
      };
    }
    const policyResult = this.policy(input);
    if (policyResult.decision === "deny") {
      const mod = await this.store.putModification({
        ...input,
        status: "rejected",
        protectedPathCheck: {
          allowed: false,
          matchedGlobs: policyResult.matchedGlobs,
          reason: policyResult.reason,
        },
      });
      return { ...policyResult, modification: mod };
    }
    const mod = await this.store.putModification({
      ...input,
      status: "proposed",
      protectedPathCheck: {
        allowed: true,
        matchedGlobs: [],
      },
    });
    return { ...policyResult, modification: mod };
  }
}
