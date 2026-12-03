/** Tool access policies (card 38.4): the rule language over the caller and the MCP tool. */
import { describe, expect, it } from 'vitest';

import {
  type ToolPolicyInput,
  ToolPolicyEngine,
  type ToolPolicyRule,
  toolConditionProblem,
} from './tool-policy.js';

const input = (
  over: { role?: string; upstream?: string; args?: Record<string, unknown> } = {},
): ToolPolicyInput => ({
  identity: {
    key: 'vk-1',
    user: 'u-1',
    role: over.role ?? 'member',
    team: 't-dev',
    project: 'prj-1',
    organization: 'org',
    end_user: '',
  },
  tool: {
    name: `github__${over.upstream ?? 'delete_repo'}`,
    server: 'github',
    upstream: over.upstream ?? 'delete_repo',
    full_name: `github__${over.upstream ?? 'delete_repo'}`,
    virtual_server: '',
    args: over.args ?? {},
  },
  request: { method: 'tools/call' },
});

const rule = (over: Partial<ToolPolicyRule> & Pick<ToolPolicyRule, 'id' | 'condition'>) => ({
  organizationId: 'org',
  name: over.id,
  enabled: true,
  priority: 10,
  mode: 'enforce' as const,
  effect: 'deny',
  ...over,
});

describe('tool policies (card 38.4)', () => {
  it('denies delete tools to everyone but the admin role', () => {
    const engine = new ToolPolicyEngine([
      rule({
        id: 'delete-admin-only',
        condition: "tool.upstream.startsWith('delete') && identity.role != 'admin'",
      }),
    ]);
    expect(engine.evaluate('org', input({ role: 'member' })).effect).toBe('deny');
    expect(engine.evaluate('org', input({ role: 'admin' })).effect).toBe('allow');
    expect(engine.evaluate('org', input({ upstream: 'list_repos' })).effect).toBe('allow');
    // Another organization's policies never apply.
    expect(engine.evaluate('org-2', input()).effect).toBe('allow');
  });

  it('reads arguments, strings as they are and other values as JSON text', () => {
    const engine = new ToolPolicyEngine([
      rule({ id: 'etc', condition: "tool.args.path.startsWith('/etc')" }),
      rule({ id: 'big', priority: 20, condition: 'int(tool.args.count) > 100' }),
      rule({ id: 'tags', priority: 30, condition: "tool.args.tags.contains('prod')" }),
    ]);
    expect(engine.evaluate('org', input({ args: { path: '/etc/passwd' } })).decidedBy?.id).toBe(
      'etc',
    );
    expect(engine.evaluate('org', input({ args: { count: 500 } })).decidedBy?.id).toBe('big');
    expect(engine.evaluate('org', input({ args: { tags: ['dev', 'prod'] } })).decidedBy?.id).toBe(
      'tags',
    );
    // A missing argument is never true: tools/list (no arguments) hides nothing here.
    expect(engine.evaluate('org', input()).effect).toBe('allow');
  });

  it('log-only policies record their match and never decide', () => {
    const engine = new ToolPolicyEngine([
      rule({ id: 'trial', mode: 'log_only', condition: "identity.role != 'admin'" }),
      rule({ id: 'allow-all', priority: 20, effect: 'allow', condition: 'true' }),
      rule({ id: 'never-reached', priority: 30, condition: 'true' }),
    ]);
    const decision = engine.evaluate('org', input());
    expect(decision.effect).toBe('allow');
    expect(decision.decidedBy?.id).toBe('allow-all');
    expect(decision.logOnly.map((r) => [r.id, r.effect])).toEqual([['trial', 'deny']]);
  });

  it('skips disabled and broken policies and reports bad conditions', () => {
    const engine = new ToolPolicyEngine([
      rule({ id: 'off', enabled: false, condition: 'true' }),
      rule({ id: 'broken', condition: 'tool.nope == 1' }),
    ]);
    expect(engine.evaluate('org', input()).effect).toBe('allow');
    expect(engine.invalid.get('broken')).toMatch(/unknown field 'tool.nope'/);
    expect(toolConditionProblem("identity.role == 'admin'")).toBeUndefined();
    expect(toolConditionProblem("request.model == 'x'")).toMatch(/unknown field/);
    expect(toolConditionProblem('tool.name')).toMatch(/true or false/);
  });
});
