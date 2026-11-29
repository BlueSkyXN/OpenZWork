import type { PermissionRuleset, PermissionUpdate } from "@zcode/contracts";

export function applyPermissionUpdates(
  current: PermissionRuleset,
  updates: PermissionUpdate[],
  exactBashCommand?: string | null,
): PermissionRuleset {
  let next: PermissionRuleset = {
    ...current,
    version: 1,
  };

  for (const update of updates) {
    if (update.type !== "addRules") continue;
    const rules = update.rules;
    if (exactBashCommand !== undefined && update.behavior === "allow") {
      // OpenZWork(OZ-C017)：只认客户端回传的本次完整建议；旧版不会把新授权当通配规则。
      if (
        exactBashCommand !== null &&
        rules.some((rule) => rule.toolName === "Bash" && rule.ruleContent === exactBashCommand)
      ) {
        const previous = Array.isArray(next.allowExactBashCommands)
          ? next.allowExactBashCommands
          : [];
        next.allowExactBashCommands = [...new Set([...previous, exactBashCommand])];
      }
      continue;
    }
    const existing = getPermissionRules(next, update.behavior);
    next = {
      ...next,
      [update.behavior]: dedupePermissionRules([...existing, ...rules]),
    };
  }

  return next;
}

function getPermissionRules(
  ruleset: PermissionRuleset,
  behavior: PermissionUpdate["behavior"],
): NonNullable<PermissionRuleset["allow"]> {
  const rules = ruleset[behavior];
  return Array.isArray(rules) ? rules : [];
}

function dedupePermissionRules(
  rules: NonNullable<PermissionRuleset["allow"]>,
): NonNullable<PermissionRuleset["allow"]> {
  const seen = new Set<string>();
  const deduped: NonNullable<PermissionRuleset["allow"]> = [];

  for (const rule of rules) {
    const key = `${rule.toolName}\u0000${rule.ruleContent ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(rule);
  }

  return deduped;
}
