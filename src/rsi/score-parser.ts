/**
 * v2.4.2 · 修复 parseTestScore 在 Vitest / Jest 多行输出中误抓 `Test Files` 行的问题。
 */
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

export function parseTestScoreV242(
  stdout: string,
  stderr: string,
  exitCode: number | null,
  timedOut = false,
): { score: number; ok: boolean; summary: string } {
  if (timedOut) return { score: 0, ok: false, summary: "timed out" };
  const fullText = `${stdout}\n${stderr}`;
  const testsLines = fullText.split(/\r?\n/).filter((line) => /^\s*Tests\b/i.test(line)).join("\n");
  const targetText = testsLines.length > 0 ? testsLines : fullText;
  const passed = lastNumber(targetText, [/(\d+)\s+passed/i, /ok\s+(\d+)\s+tests?/i, /(\d+)\s+ok\b/i]);
  const failed = lastNumber(targetText, [/(\d+)\s+failed/i, /(\d+)\s+errors?/i, /(\d+)\s+failing/i]);
  if (passed !== null && (failed !== null || passed > 0)) {
    const total = passed + (failed ?? 0);
    return { score: total > 0 ? passed / total : 0, ok: exitCode === 0 && (failed ?? 0) === 0, summary: `${passed} passed, ${failed ?? 0} failed (exit=${exitCode})` };
  }
  if (failed !== null && failed > 0) return { score: 0, ok: false, summary: `0 passed, ${failed} failed (exit=${exitCode})` };
  const ok = exitCode === 0;
  return { score: ok ? 1 : 0, ok, summary: `exit=${exitCode}` };
}
