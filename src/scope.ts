/** Stable project scope used for automatic cross-session memory reuse. */
import { createHash } from "node:crypto";
import type { Agent } from "@deepseek-ai/dsh-agent";

/**
 * Return a stable, non-path-revealing id for the Agent's workspace.
 * Sessions without a cwd remain isolated to their Agent id.
 */
export function workspaceExperimentId(agent: Agent): string {
  const cwd = agent.session.header.cwd;
  if (!cwd) return `session:${String(agent.id)}`;
  const digest = createHash("sha256").update(cwd).digest("hex").slice(0, 24);
  return `workspace:${digest}`;
}
