import { describe, expect, it } from "vitest";
import type { Agent } from "@deepseek-ai/dsh-agent";

import { workspaceExperimentId } from "../src/scope.js";

function agent(id: string, cwd?: string): Agent {
  return {
    id,
    session: { header: { cwd } },
  } as unknown as Agent;
}

describe("workspaceExperimentId", () => {
  it("shares a stable scope across sessions in one workspace", () => {
    expect(workspaceExperimentId(agent("session-a", "/workspace/project"))).toBe(
      workspaceExperimentId(agent("session-b", "/workspace/project")),
    );
  });

  it("isolates different workspaces without exposing their paths", () => {
    const first = workspaceExperimentId(agent("session-a", "/workspace/one"));
    const second = workspaceExperimentId(agent("session-a", "/workspace/two"));
    expect(first).not.toBe(second);
    expect(first).toMatch(/^workspace:[a-f0-9]{24}$/);
    expect(first).not.toContain("/workspace/one");
  });

  it("falls back to session isolation when cwd is absent", () => {
    expect(workspaceExperimentId(agent("session-a"))).toBe("session:session-a");
  });
});
