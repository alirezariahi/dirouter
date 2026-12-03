/**
 * Tool access policies (card 38.4): who may see and call which MCP tool with which arguments,
 * written in the routing rule language (card 32.2, rules-expr.ts) over the caller and the tool.
 *
 *   tool.upstream.startsWith('delete') && identity.role != 'admin'
 *   tool.full_name == 'files__write' && tool.args.path.startsWith('/etc')
 *
 * Variables:
 * - `identity.key`, `identity.user` (the member who created the key), `identity.role` (that
 *   member's role: owner, admin, member or viewer; '' when unknown), `identity.team`,
 *   `identity.project`, `identity.organization`, `identity.end_user` (the `x-dirouter-user`
 *   header)
 * - `tool.name` (the name the client sees), `tool.server` (upstream server slug), `tool.upstream`
 *   (the tool's name there), `tool.full_name` (`<server>__<tool>`, the same through any alias),
 *   `tool.virtual_server` (slug of the virtual server, '' on /mcp), `tool.args` (the call's
 *   arguments; a value that is not a string reads as its JSON text, e.g. `int(tool.args.count)`)
 * - `request.method`: `tools/list` or `tools/call`
 *
 * Policies of an organization run in priority order. Enforcing policies decide: the first one whose
 * condition holds applies its effect (`allow` ends the evaluation and lets the call through, `deny`
 * refuses it). A log-only policy never decides: when its condition holds the match is recorded with
 * the effect it would have had, and evaluation goes on. Nothing matching means allowed.
 *
 * tools/list is checked with no arguments, so a policy on an argument (whose value is then missing,
 * which is never true) hides nothing and is enforced when the tool is called.
 */
import {
  compileConditionExpression,
  type CompiledCondition,
  ExpressionError,
  type VariableSet,
} from './rules-expr.js';

export const TOOL_POLICY_VARIABLES = {
  identity: {
    key: 'string',
    user: 'string',
    role: 'string',
    team: 'string',
    project: 'string',
    organization: 'string',
    end_user: 'string',
  },
  tool: {
    name: 'string',
    server: 'string',
    upstream: 'string',
    full_name: 'string',
    virtual_server: 'string',
    args: 'map',
  },
  request: { method: 'string' },
} as const satisfies VariableSet;

export interface ToolPolicyInput {
  identity: Record<keyof (typeof TOOL_POLICY_VARIABLES)['identity'], string>;
  tool: {
    name: string;
    server: string;
    upstream: string;
    full_name: string;
    virtual_server: string;
    args: Record<string, unknown>;
  };
  request: { method: 'tools/list' | 'tools/call' };
}

/** An argument as the language reads it: strings as they are, anything else as JSON text. */
function argument(args: Record<string, unknown>, name: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(args, name)) return null;
  const value = args[name];
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

const read = (root: string, name: string) => {
  if (root === 'tool' && name === 'args')
    return (x: ToolPolicyInput) => (entry: string) => argument(x.tool.args, entry);
  return (x: ToolPolicyInput) =>
    (x[root as keyof ToolPolicyInput] as Record<string, unknown>)[name] ?? '';
};

/** Throws ExpressionError when the condition does not compile or is not true/false. */
export function compileToolCondition(source: string): CompiledCondition<ToolPolicyInput> {
  return compileConditionExpression<ToolPolicyInput>(source, TOOL_POLICY_VARIABLES, read);
}

/** Validation helper for the control plane: undefined when valid, otherwise the problem. */
export function toolConditionProblem(source: string): string | undefined {
  try {
    compileToolCondition(source);
    return undefined;
  } catch (error) {
    return error instanceof ExpressionError ? error.message : String(error);
  }
}

export interface ToolPolicyRule {
  id: string;
  organizationId: string;
  name: string;
  enabled: boolean;
  priority: number;
  mode: 'enforce' | 'log_only';
  effect: string;
  condition: string;
}

export interface ToolPolicyDecision<R extends ToolPolicyRule> {
  /** The effect that applies: the deciding policy's, or `allow` when none decided. */
  effect: R['effect'] | 'allow';
  /** The enforcing policy that decided. */
  decidedBy?: R;
  /** Log-only policies whose condition held, in order, with the effect they would have had. */
  logOnly: R[];
}

export class ToolPolicyEngine<R extends ToolPolicyRule> {
  readonly #byOrg = new Map<string, { rule: R; condition: CompiledCondition<ToolPolicyInput> }[]>();
  /** Policies that could not be compiled (id → problem); they are skipped, never evaluated. */
  readonly invalid = new Map<string, string>();

  constructor(rules: readonly R[]) {
    const sorted = [...rules]
      .filter((r) => r.enabled)
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
    for (const rule of sorted) {
      let condition: CompiledCondition<ToolPolicyInput>;
      try {
        condition = compileToolCondition(rule.condition);
      } catch (error) {
        this.invalid.set(rule.id, (error as Error).message);
        continue;
      }
      let list = this.#byOrg.get(rule.organizationId);
      if (!list) this.#byOrg.set(rule.organizationId, (list = []));
      list.push({ rule, condition });
    }
  }

  /** Whether the organization has any policy (the common case is none: no work). */
  has(organizationId: string): boolean {
    return this.#byOrg.has(organizationId);
  }

  evaluate(organizationId: string, input: ToolPolicyInput): ToolPolicyDecision<R> {
    const decision: ToolPolicyDecision<R> = { effect: 'allow', logOnly: [] };
    for (const { rule, condition } of this.#byOrg.get(organizationId) ?? []) {
      if (!condition.evaluate(input)) continue;
      if (rule.mode === 'log_only') {
        decision.logOnly.push(rule);
        continue;
      }
      decision.effect = rule.effect;
      decision.decidedBy = rule;
      break;
    }
    return decision;
  }
}
