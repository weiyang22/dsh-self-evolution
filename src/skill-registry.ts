/**
 * Skill lifecycle registry — closes the G2 tombstone loop.
 *
 * A promoted skill lives on THREE channels at once:
 *   1. store record (evalStatus: pending-eval → verified | tombstoned)
 *   2. runtime registration (ctx.skills.register — model-invocable now)
 *   3. persisted SKILL.md under the user skills root (~/.dsh/skills)
 *
 * Before this module existed, tombstoning only flipped channel 1: the
 * runtime registration was never revoked (its disposer was discarded) and
 * the SKILL.md file was never removed, so the next process start reloaded
 * tombstoned skills as plain user skills — the G2 verdict was bypassed.
 *
 * SkillRegistry tracks channel 2 per skillId so `retire()` can revoke both
 * channel 2 and 3 when the eval verdict lands on "tombstoned".
 */
import { rm } from "node:fs/promises";
import path from "node:path";

import { skillMarkdownPath } from "./skill-files.js";

export interface SkillRegistration {
  /** Skill name (also the SKILL.md directory name under the skills root). */
  name: string;
  /** Disposer returned by the host skill registry, when registered. */
  dispose?: () => void;
}

export class SkillRegistry {
  private readonly regs = new Map<string, SkillRegistration>();

  track(skillId: string, registration: SkillRegistration): void {
    this.regs.set(skillId, registration);
  }

  /** Name lookup for reconciliation of records promoted before tracking. */
  nameOf(skillId: string): string | undefined {
    return this.regs.get(skillId)?.name;
  }

  /**
   * Revoke a tombstoned skill: unregister the runtime skill (best-effort)
   * and remove its persisted SKILL.md directory. Returns true when at
   * least one channel had something to remove. Never throws — callers log.
   */
  async retire(
    skillId: string,
    name: string | undefined,
    skillFilesRoot?: string,
  ): Promise<boolean> {
    let removed = false;
    const reg = this.regs.get(skillId);
    if (reg?.dispose) {
      try {
        reg.dispose();
        removed = true;
      } catch {
        // Host may have already dropped it; the disk channel still retires.
      }
    }
    this.regs.delete(skillId);
    const dirName = name ?? reg?.name;
    if (skillFilesRoot && dirName) {
      try {
        const dir = path.dirname(skillMarkdownPath(skillFilesRoot, dirName));
        await rm(dir, { recursive: true, force: true });
        removed = true;
      } catch {
        // rm(force) already swallows ENOENT; anything else is non-fatal.
      }
    }
    return removed;
  }
}
