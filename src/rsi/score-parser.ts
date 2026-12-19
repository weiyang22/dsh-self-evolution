/**
 * v2.5.2 · ANSI 免疫测试得分解析器（保持 `parseTestScoreV242` 导出兼容）。
 */

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function lastNumber(text: string, patterns: readonly RegExp[]): number | null {
  for (const re of patterns) {
    const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
    const globalRe = new RegExp(re.source, flags);
    let last: number | null = null;
    for (const m of text.matchAll(globalRe)) {
      if (m[1] !== undefined) {
        const n = Number.parseInt(m[1], 10);
        if (Number.isFinite(n)) last = n;
      }
    }
    if (last !== null) return last;
  }
  return null;
}

export function parseTestScoreV251(
  stdout: string,
  stderr: string,
  exitCode: number | null,
  timedOut = false,
): { score: number; ok: boolean; summary: string } {
  if (timedOut) {
    return { score: 0, ok: false, summary: "timed out" };
  }

  const fullText = stripAnsi(`${stdout}\n${stderr}`);
  const testsLines = fullText
    .split(/\r?\n/)
    .filter((line) => /^\s*Tests\b/i.test(line))
    .join("\n");
  const targetText = testsLines.length > 0 ? testsLines : fullText;

  const passed = lastNumber(targetText, [
    /(\d+)\s+passed/i,
    /ok\s+(\d+)\s+tests?/i,
    /(\d+)\s+ok\b/i,
  ]);
  const failed = lastNumber(targetText, [
    /(\d+)\s+failed/i,
    /(\d+)\s+errors?/i,
    /(\d+)\s+failing/i,
  ]);

  if (passed !== null && (failed !== null || passed > 0)) {
    const total = passed + (failed ?? 0);
    const score = total > 0 ? passed / total : 0;
    const ok = exitCode === 0 && (failed ?? 0) === 0;
    return {
      score,
      ok,
      summary: `${passed} passed, ${failed ?? 0} failed (exit=${exitCode})`,
    };
  }

  if (failed !== null && failed > 0) {
    return { score: 0, ok: false, summary: `0 passed, ${failed} failed (exit=${exitCode})` };
  }

  const ok = exitCode === 0;
  return { score: ok ? 1 : 0, ok, summary: `exit=${exitCode}` };
}

export const parseTestScoreV242 = parseTestScoreV251;
