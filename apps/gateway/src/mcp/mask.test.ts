/**
 * What an approver sees of a tool call's arguments (card 38.5): everything, real secrets masked,
 * and any cut marked; and the hash the approval binds to.
 */
import { describe, expect, it } from 'vitest';

import { approvalArguments, argumentsHash, MORE_KEYS } from './mask.js';

describe('approval arguments', () => {
  it('shows what the call log would hide, and masks only real secrets', () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 60; i++) wide[`k${String(i)}`] = i;
    const { value, truncated } = approvalArguments({
      sql: `select 1 ${'-'.repeat(300)} ; drop table users`,
      session_sql: 'delete from sessions',
      password: 'hunter2-but-longer',
      passwordHint: 'the name of my cat',
      nested: { a: { b: { c: { d: { e: 'deep' } } } } },
      wide,
      note: 'key sk-ant-AbCdEfGhIjKlMnOpQrStUvWx0123 inside',
    });
    expect(truncated).toBe(false);
    expect(value.sql).toMatch(/drop table users$/);
    expect(value.session_sql).toBe('delete from sessions');
    expect(value.password).toBe('[secret masked: 18 characters]');
    expect(value.passwordHint).toBe('the name of my cat');
    expect(value.nested).toEqual({ a: { b: { c: { d: { e: 'deep' } } } } });
    expect(Object.keys(value.wide as object)).toHaveLength(60);
    expect(value.note).toBe('key [secret masked: sk_key] inside');
  });

  it('marks every cut with what is missing', () => {
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 1_005; i++) many[`k${String(i)}`] = i;
    const { value, truncated } = approvalArguments({ long: 'y'.repeat(8_010), many });
    expect(truncated).toBe(true);
    expect(value.long).toMatch(/…\[truncated: 10 more characters not shown\]$/);
    expect((value.many as Record<string, unknown>)[MORE_KEYS]).toBe(
      '[truncated: 5 more keys not shown]',
    );
  });

  it('hashes equal arguments the same whatever the key order, and different ones apart', () => {
    expect(argumentsHash({ a: 1, b: { c: 2, d: 3 } })).toBe(
      argumentsHash({ b: { d: 3, c: 2 }, a: 1 }),
    );
    expect(argumentsHash({ a: 1 })).not.toBe(argumentsHash({ a: '1' }));
  });
});
