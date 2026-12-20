/**
 * Skill lifecycle registry — closes the G2 tombstone loop safely (v2.6.0 · R17).
 *
 * 绝不按名称递归删除 ~/.dsh/skills/<name>/：磁盘清理委托给
 * `removeManagedSkillMarkdown`，校验归属清单、skillId/experimentId 与文件哈希，
 * 仅删除插件自身写出且未被用户改写的单个 SKILL.md。
 */
import { removeManagedSkillMarkdown } from "./skill-files.js";

export interface SkillRegistration {
  /** Skill name (also the SKILL.md directory name under the skills root). */
  name: string;
  /** Optional workspace experiment scope owning this registration. */
  experimentId?: string;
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
   * and safely remove ONLY the plugin-owned SKILL.md file (never recursive rm).
   */
  async retire(
    skillId: string,
    name: string | undefined,
    skillFilesRoot?: string,
    experimentId?: string,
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
        const diskRemoved = await removeManagedSkillMarkdown(skillFilesRoot, dirName, {
          skillId,
          ...(experimentId ?? reg?.experimentId
            ? { experimentId: experimentId ?? reg?.experimentId }
            : {}),
        });
        if (diskRemoved) removed = true;
      } catch {
        // Never throw on retire — preserve user files on any ambiguity.
      }
    }
    return removed;
  }
}
