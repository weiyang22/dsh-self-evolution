/**
 * Trace-to-Eval 冷启动评测集生成器（v2.4.2）。
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isTrivialUserSeed } from "./recall-seed.js";
import type { EvalTask } from "./g2-provider.js";

export interface TraceExtractOptions {
  experimentId?: string;
  minChars?: number;
  maxTasks?: number;
}

interface RawTraceLine {
  attributes?: Record<string, unknown>;
  body?: { content?: Array<{ type?: string; text?: string }> };
}

function experimentIdFromCwd(cwd: string): string {
  const digest = createHash("sha256").update(cwd).digest("hex").slice(0, 24);
  return `workspace:${digest}`;
}

function extractUserText(line: RawTraceLine): string {
  const blocks = line.body?.content;
  if (!Array.isArray(blocks)) return "";
  return blocks
    .filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

export function extractEvalTasksFromJsonl(jsonlContent: string, options: TraceExtractOptions = {}): EvalTask[] {
  const minChars = options.minChars ?? 12;
  const maxTasks = options.maxTasks ?? 50;
  const seen = new Set<string>();
  const tasks: EvalTask[] = [];
  for (const rawLine of jsonlContent.split("\n")) {
    if (tasks.length >= maxTasks) break;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed: RawTraceLine;
    try { parsed = JSON.parse(trimmed) as RawTraceLine; } catch { continue; }
    const attrs = parsed.attributes ?? {};
    if (attrs["event.type"] !== "user/message") continue;
    if (options.experimentId) {
      const cwd = typeof attrs["session.cwd"] === "string" ? attrs["session.cwd"] : "";
      if (!cwd || experimentIdFromCwd(cwd) !== options.experimentId) continue;
    }
    const query = extractUserText(parsed).slice(0, 500);
    if (query.length < minChars || isTrivialUserSeed(query)) continue;
    const norm = query.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(norm)) continue;
    seen.add(norm);
    const hash = createHash("sha256").update(norm).digest("hex").slice(0, 8);
    tasks.push({ id: `trace_${hash}`, query, expected_behavior: "inject-helpful" });
  }
  return tasks;
}

export async function buildEvalSetFromTraces(
  tracesRoot: string,
  outputFile: string,
  options: TraceExtractOptions = {},
): Promise<{ written: number; outputFile: string }> {
  const maxTasks = options.maxTasks ?? 50;
  const seen = new Set<string>();
  const collected: EvalTask[] = [];
  let dayDirs: string[] = [];
  try { dayDirs = (await readdir(tracesRoot)).sort().reverse(); } catch { return { written: 0, outputFile }; }
  for (const day of dayDirs) {
    if (collected.length >= maxTasks) break;
    const dayPath = path.join(tracesRoot, day);
    let files: string[];
    try { files = (await readdir(dayPath)).filter((f) => f.endsWith(".jsonl")).sort().reverse(); } catch { continue; }
    for (const file of files) {
      if (collected.length >= maxTasks) break;
      const content = await readFile(path.join(dayPath, file), "utf8").catch(() => "");
      if (!content) continue;
      for (const task of extractEvalTasksFromJsonl(content, { ...options, maxTasks: maxTasks - collected.length })) {
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        collected.push(task);
        if (collected.length >= maxTasks) break;
      }
    }
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  const body = collected.map((t) => JSON.stringify(t)).join("\n") + (collected.length ? "\n" : "");
  await writeFile(outputFile, body, "utf8");
  return { written: collected.length, outputFile };
}
