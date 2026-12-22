// OpenZWork(OZ-F012)：只报告单次等待足以耗尽整例期限的位置，不修改测试或 Vitest 配置。
import { appendFile, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { parse } from "yaml";

// CLI 各包可能安装不同版本的 Vitest，按执行目录解析其配置与默认值。
async function configFor(root, config) {
  const require = createRequire(resolve(root, "package.json"));
  const { resolveConfig } = await import(pathToFileURL(require.resolve("vitest/node")).href);
  const { vitestConfig } = await resolveConfig({
    root: resolve(root),
    config: config && resolve(root, config),
    watch: false,
  });
  return vitestConfig;
}

export async function collectTargets(workflow) {
  const targets = new Map();
  const core = await configFor(".", "vitest.core.config.ts");
  for (const { test } of core.projects) {
    for (const file of test.include) targets.set(file, test.testTimeout ?? core.testTimeout);
  }

  // 只识别仓库中逐行点名文件的调用，不执行 workflow 中的 shell。
  const defaults = new Map();
  for (const step of workflow.jobs.checks.steps) {
    for (const line of step.run?.split("\n") ?? []) {
      const match = line
        .trim()
        .match(/^pnpm --filter @(?:zcode|openzwork)\/([\w-]+) exec vitest run (.+)$/);
      if (!match) continue;
      const [, pkg, args] = match;
      const root = `apps/zcode-cli/packages/${pkg}`;
      const config = args.match(/(?:^|\s)--config[= ](\S+)/)?.[1];
      const key = `${root}:${config ?? ""}`;
      if (!defaults.has(key)) defaults.set(key, (await configFor(root, config)).testTimeout);
      const override = args.match(/(?:^|\s)--(?:testTimeout|test-timeout)[= ](\S+)/)?.[1];
      const timeout = override === undefined ? defaults.get(key) : Number(override);
      if (!Number.isFinite(timeout) || timeout < 0) continue;
      for (const arg of args.split(/\s+/)) {
        if (!/^tests?\/[\w./-]+\.test\.[cm]?[jt]sx?$/.test(arg)) continue;
        const file = `${root}/${arg}`;
        targets.set(file, Math.min(timeout, targets.get(file) ?? Infinity));
      }
    }
  }
  return targets;
}

export function checkFile(file, text, defaultMs) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) throw new Error(`无法解析测试文件：${file}`);
  // 只绑定当前文件，避免按字符串匹配到注释、同名局部变量或其他库的 waitFor。
  const options = { noResolve: true, noLib: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = () => source;
  const checker = ts.createProgram([file], options, host).getTypeChecker();
  const declaration = (id) => checker.getSymbolAtLocation(id)?.declarations?.[0];
  const line = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const hits = [];

  function api(node) {
    if (ts.isPropertyAccessExpression(node)) return `${api(node.expression)}.${node.name.text}`;
    if (ts.isCallExpression(node)) {
      const name = api(node.expression);
      return /\.(each|for)$/.test(name) ? name : "";
    }
    if (!ts.isIdentifier(node)) return "";
    const spec = declaration(node);
    if (!spec || !ts.isImportSpecifier(spec)) return "";
    const from = spec.parent.parent.parent.moduleSpecifier.text;
    const name = (spec.propertyName ?? spec.name).text;
    if (from === "vitest") return name;
    return from.startsWith("@testing-library/") && name === "waitFor" ? name : "";
  }

  function unwrap(node, seen = new Set()) {
    if (!node || seen.has(node)) return;
    if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node))
      return unwrap(node.expression, seen);
    if (!ts.isIdentifier(node)) return node;
    const decl = declaration(node);
    if (decl && ts.isVariableDeclaration(decl) && decl.parent.flags & ts.NodeFlags.Const) {
      seen.add(node);
      return unwrap(decl.initializer, seen);
    }
  }

  function timeout(arg, inherited) {
    if (!arg) return inherited;
    const value = unwrap(arg);
    if (!value) return;
    if (ts.isNumericLiteral(value)) return Number(value.text);
    if (!ts.isObjectLiteralExpression(value)) return;
    if (value.properties.some((p) => ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name)))
      return;
    const prop = value.properties.find((p) => p.name.text === "timeout");
    if (!prop) return inherited;
    const ms = unwrap(
      ts.isShorthandPropertyAssignment(prop)
        ? checker.getShorthandAssignmentValueSymbol(prop)?.valueDeclaration?.initializer
        : prop.initializer,
    );
    if (ms && ts.isNumericLiteral(ms)) return Number(ms.text);
  }

  function changesTiming(node) {
    if (
      ts.isCallExpression(node) &&
      ["vi.useFakeTimers", "vi.setConfig"].includes(api(node.expression))
    )
      return true;
    return ts.forEachChild(node, changesTiming);
  }

  let sharedTimingOverride = false;
  function visit(node, testMs, testLine, follow = true) {
    if (ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node)) {
      const name = api(node.expression);
      const args = node.arguments;
      if (/^(describe|it|test)(\.(each|for|only|concurrent|sequential))*$/.test(name)) {
        const i = args.findIndex((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
        if (i < 1) return;
        const suite = name.startsWith("describe");
        if (!suite && changesTiming(args[i].body)) return;
        const ms = timeout(i === 1 ? args[2] : args[1], testMs);
        visit(args[i].body, ms, suite ? undefined : line(node));
        return;
      }
      // 公共钩子可能改变后续全部用例的计时，无法静态确认恢复点。
      if (
        !testLine &&
        ["beforeEach", "beforeAll", "vi.useFakeTimers", "vi.setConfig"].includes(name) &&
        changesTiming(node)
      )
        sharedTimingOverride = true;
      if (testLine && testMs > 0) {
        if (["vi.waitFor", "vi.waitUntil", "waitFor", "expect.poll"].includes(name)) {
          const waitMs = timeout(args[1]);
          if (waitMs >= testMs) hits.push({ testLine, waitLine: line(node), waitMs, testMs });
        } else if (follow && ts.isIdentifier(node.expression)) {
          const decl = declaration(node.expression);
          const helper = decl && ts.isFunctionDeclaration(decl) ? decl : unwrap(node.expression);
          if (helper && ts.isFunctionLike(helper) && helper.body && !changesTiming(helper.body))
            visit(helper.body, testMs, testLine, false);
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, testMs, testLine, follow));
  }
  visit(source, defaultMs);
  return sharedTimingOverride ? [] : hits;
}

if (import.meta.main) {
  const targets = await collectTargets(parse(await readFile(".github/workflows/ci.yml", "utf8")));
  const findings = [];
  for (const [file, ms] of targets) {
    for (const hit of checkFile(file, await readFile(file, "utf8"), ms)) {
      findings.push(
        `- \`${file}:${hit.waitLine}\` 用例第 ${hit.testLine} 行，等待 ${hit.waitMs} ms，整例 ${hit.testMs} ms`,
      );
    }
  }
  const report = [
    `### 测试时限检查 · ${targets.size} 个文件，${findings.length} 处待复核（仅提示）`,
    ...findings,
  ].join("\n");
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(process.env.GITHUB_STEP_SUMMARY, report + "\n");
}
