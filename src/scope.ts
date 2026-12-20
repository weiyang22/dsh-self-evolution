/** Stable project scope used for automatic cross-session memory reuse (v2.6.0 · R09 parity). */
import { createHash } from "node:crypto";
import path from "node:path";
import type { Agent } from "@deepseek-ai/dsh-agent";

/**
 * 统一的工作区路径归一化（DSH 与 MCP 桥接共用）：
 * 消除末尾路径分隔符（/path/to/ws/ vs /path/to/ws）与相对路径带来的哈希不一致。
 */
export function normalizeWorkspacePath(cwd: string): string {
  return path.resolve(cwd.trim());
}

/** 根据工作区路径推导确定性 workspace:<24hex> 作用域 ID。 */
export function workspaceExperimentIdFromPath(cwd: string): string {
  const normalized = normalizeWorkspacePath(cwd);
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 24);
  return `workspace:${digest}`;
}

/**
 * Return a stable, non-path-revealing id for the Agent's workspace.
 * Sessions without a cwd remain isolated to their Agent id.
 */
export function workspaceExperimentId(agent: Agent): string {
  const cwd = agent.session.header.cwd;
  if (!cwd) return `session:${String(agent.id)}`;
  return workspaceExperimentIdFromPath(cwd);
}
