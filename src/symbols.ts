/**
 * 符号定位（v2.4）：抗重构的证据锚点。
 *
 * 问题：v2.3 的 staleness 只看「行区间哈希是否仍匹配」。一旦文件被整体
 * 重构（imports 增删、函数上移、格式化），哈希必然失配，于是所有相关事实
 * 同时变 changed——但**符号其实还在**，只是挪了位置。这会让「证据仍有效」
 * 的旧知识被无差别降级，也让 reviewer 无法自动修复锚点。
 *
 * 方案：当哈希失配时，再尝试按 `evidenceRef.symbol` 重新定位声明区间：
 *  - TypeScript/JavaScript：用 TypeScript 编译器 API 解析 AST，精确匹配
 *    函数/类/接口/类型/变量声明（含 export 包装与嵌套方法），返回声明
 *    的起止行；
 *  - Python/Go/Rust/Java 等：退化为受约束的词法扫描（`def name`、`func
 *    name`、`fn name`、`class name`、`name =` 等），再按缩进/花括号估算块尾；
 *  - 两者都找不到 → 返回 null，调用方按「陈旧」处理。
 *
 * 设计取舍：
 *  - typescript 动态 import + try/catch：生产环境即使没装 typescript 也能
 *    退化为词法扫描，不会因缺依赖而崩；
 *  - 只做「定位」，不自动改写哈希：改写哈希等于放弃防伪造性质，改由上层
 *    （人工/approve 流程）决定是否接受新锚点；
 *  - 纯函数无 I/O，便于单测。
 */

export interface SymbolRange {
  startLine: number;
  endLine: number;
  /** 声明种类（function/class/interface/type/const/method/lexical）。 */
  kind: string;
  /** 定位方式：ast 精确 / lexical 近似。 */
  via: "ast" | "lexical";
}

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

function extensionOf(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  return dot === -1 ? "" : filePath.slice(dot).toLowerCase();
}

/**
 * 在给定文本里按符号名定位声明区间。
 * @param text 文件全文
 * @param symbol 符号名（如 `computeFactStaleness`）
 * @param filePath 用于选择语言策略（扩展名优先，缺失时按词汇特征猜测）
 */
export async function findSymbolRange(
  text: string,
  symbol: string,
  filePath = "",
): Promise<SymbolRange | null> {
  const name = symbol.trim();
  if (!name) return null;
  const ext = extensionOf(filePath);
  if (TS_EXTENSIONS.has(ext) || (!ext && /^\s*(import|export|function|const|class)/m.test(text))) {
    const viaAst = await findViaTypeScriptAst(text, name);
    if (viaAst) return viaAst;
  }
  return findViaLexicalScan(text, name, ext);
}

// ─── TypeScript AST ────────────────────────────────────────────────────

interface TsNode {
  kind: number;
  name?: { getText(sf: unknown): string };
  getStart(sf?: unknown): number;
  getEnd(): number;
  declarations?: TsNode[];
  declarationList?: { declarations?: TsNode[] };
  members?: TsNode[];
  statement?: TsNode;
  expression?: TsNode;
  modifiers?: Array<{ getText(sf?: unknown): string }>;
}

async function findViaTypeScriptAst(text: string, symbol: string): Promise<SymbolRange | null> {
  let ts: typeof import("typescript");
  try {
    ts = await import("typescript");
  } catch {
    return null;
  }
  const sf = ts.createSourceFile(
    "probe.ts",
    text,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
  );
  const lineOf = (pos: number): number =>
    sf.getLineAndCharacterOfPosition(pos).line + 1;

  const rangeOf = (node: TsNode, kind: string): SymbolRange => ({
    startLine: lineOf(node.getStart(sf)),
    endLine: lineOf(node.getEnd()),
    kind,
    via: "ast",
  });

  const kindOf = (node: TsNode): string | null => {
    switch (node.kind) {
      case ts.SyntaxKind.FunctionDeclaration:
        return "function";
      case ts.SyntaxKind.ClassDeclaration:
        return "class";
      case ts.SyntaxKind.InterfaceDeclaration:
        return "interface";
      case ts.SyntaxKind.TypeAliasDeclaration:
        return "type";
      case ts.SyntaxKind.EnumDeclaration:
        return "enum";
      case ts.SyntaxKind.VariableStatement:
        return "const";
      case ts.SyntaxKind.MethodDeclaration:
        return "method";
      case ts.SyntaxKind.PropertyDeclaration:
        return "property";
      default:
        return null;
    }
  };

  let found: SymbolRange | null = null;
  const visit = (node: TsNode): void => {
    if (found) return;
    const declaredName = node.name?.getText(sf);
    if (declaredName === symbol) {
      const kind = kindOf(node);
      if (kind) {
        found = rangeOf(node, kind);
        return;
      }
    }
    // const a = ..., const b = ...：名字在 declarationList 里。
    if (node.kind === ts.SyntaxKind.VariableStatement && node.declarationList?.declarations) {
      for (const decl of node.declarationList.declarations) {
        if (decl.name?.getText(sf) === symbol) {
          found = rangeOf(node, "const");
          return;
        }
      }
    }
    const children: TsNode[] = [];
    // 遍历用 ts.forEachChild 以覆盖所有节点类型。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ts as any).forEachChild(node, (child: TsNode) => {
      children.push(child);
    });
    for (const child of children) visit(child);
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (ts as any).forEachChild(sf, (child: TsNode) => {
    if (!found) visit(child);
  });
  return found;
}

// ─── 词法扫描（非 TS 语言 / typescript 不可用时）────────────────────────

interface LexicalPattern {
  pattern: RegExp;
  kind: string;
  /** 块结束方式：缩进（python）或花括号计数。 */
  body: "indent" | "brace" | "line";
}

const LEXICAL_PATTERNS: readonly LexicalPattern[] = [
  { pattern: /^\s*(?:async\s+)?def\s+NAME\s*\(/i, kind: "function", body: "indent" },
  { pattern: /^\s*class\s+NAME\b/i, kind: "class", body: "indent" },
  { pattern: /^\s*func\s+(?:\([^)]*\)\s*)?NAME\s*\(/, kind: "function", body: "brace" },
  { pattern: /^\s*fn\s+NAME\s*[<(]/, kind: "function", body: "brace" },
  { pattern: /^\s*(?:public|private|protected|static|final|\s)*class\s+NAME\b/, kind: "class", body: "brace" },
  { pattern: /^\s*type\s+NAME\s*(?:struct|interface)?\s*\{/, kind: "type", body: "brace" },
  { pattern: /^\s*(?:const|let|var)\s+NAME\s*=/, kind: "const", body: "line" },
  { pattern: /^\s*NAME\s*=\s*\(/, kind: "function", body: "indent" },
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findViaLexicalScan(
  text: string,
  symbol: string,
  _ext: string,
): SymbolRange | null {
  const lines = text.split(/\r?\n/);
  const escaped = escapeRegExp(symbol);
  for (const spec of LEXICAL_PATTERNS) {
    const re = new RegExp(spec.pattern.source.replace(/NAME/g, escaped), spec.pattern.flags);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (!re.test(line)) continue;
      const endLine = estimateBlockEnd(lines, i, spec.body);
      return { startLine: i + 1, endLine, kind: spec.kind, via: "lexical" };
    }
  }
  return null;
}

function estimateBlockEnd(
  lines: string[],
  startIndex: number,
  body: "indent" | "brace" | "line",
): number {
  if (body === "line") return startIndex + 1;
  if (body === "indent") {
    const baseIndent = leadingSpaces(lines[startIndex] ?? "");
    let last = startIndex;
    for (let i = startIndex + 1; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (line.trim().length === 0) continue;
      const indent = leadingSpaces(line);
      if (indent <= baseIndent) break;
      last = i;
    }
    return last + 1;
  }
  // brace：从声明行起计数 { }，平衡后结束（上限 2000 行防跑飞）。
  let depth = 0;
  let sawBrace = false;
  for (let i = startIndex; i < Math.min(lines.length, startIndex + 2000); i++) {
    const line = lines[i] ?? "";
    for (const ch of line) {
      if (ch === "{") {
        depth += 1;
        sawBrace = true;
      } else if (ch === "}") {
        depth -= 1;
      }
    }
    if (sawBrace && depth <= 0) return i + 1;
  }
  return Math.min(lines.length, startIndex + 1);
}

function leadingSpaces(line: string): number {
  const m = /^(\s*)/.exec(line);
  return m ? m[1]!.replace(/\t/g, "    ").length : 0;
}

/** 供 staleness / 报告使用的一句话说明（找不到则 null）。 */
export async function describeSymbolRelocation(
  text: string,
  symbol: string,
  filePath: string,
  declaredRange?: { startLine: number; endLine: number },
): Promise<string | null> {
  const found = await findSymbolRange(text, symbol, filePath);
  if (!found) return null;
  if (
    declaredRange &&
    found.startLine === declaredRange.startLine &&
    found.endLine === declaredRange.endLine
  ) {
    return null;
  }
  const at = declaredRange
    ? `was lines ${declaredRange.startLine}-${declaredRange.endLine}, now`
    : "now";
  return `symbol '${symbol}' ${at} lines ${found.startLine}-${found.endLine} (${found.via} ${found.kind})`;
}
