/**
 * Gate tickets are single-use (card 38.3, security review): the `requestState` of a round resumes
 * its call once, and a replay is refused. Without Valkey (one replica) the used tickets are kept in
 * memory; the Valkey side runs in approval.test.ts.
 */
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { KEYS, type McpKit, startMcpKit } from '../testing/mcp-kit.js';
import { TicketLedger } from './elicitation.js';

describe('the ticket ledger', () => {
  it('uses a ticket once, in memory', async () => {
    const ledger = new TicketLedger(() => undefined);
    expect(await ledger.use('t1')).toBe('ok');
    expect(await ledger.use('t1')).toBe('used');
    expect(await ledger.use('t2')).toBe('ok');
  });

  it('asks Valkey with SET NX, and refuses when Valkey cannot say', async () => {
    const seen: unknown[][] = [];
    let answer: Promise<string | null> = Promise.resolve('OK');
    const redis = {
      set: (...args: unknown[]) => {
        seen.push(args);
        return answer;
      },
    } as unknown as Redis;
    const ledger = new TicketLedger(() => redis);
    expect(await ledger.use('t1')).toBe('ok');
    expect(seen[0]).toEqual(['dirouter:mcp-ticket:t1', '1', 'PX', expect.any(Number), 'NX']);
    answer = Promise.resolve(null);
    expect(await ledger.use('t1')).toBe('used');
    answer = Promise.reject(new Error('down'));
    expect(await ledger.use('t3')).toBe('unavailable');
  });
});

describe('a replayed request state without Valkey', () => {
  let kit: McpKit;
  const CAPS = { elicitation: { form: {} } };
  const call = (extra: Record<string, unknown> = {}) =>
    kit.modern(
      KEYS.dev,
      'tools/call',
      { name: 'modern__twice', arguments: { action: 'pay' }, ...extra },
      { capabilities: CAPS },
    );
  beforeAll(async () => {
    kit = await startMcpKit({}, {}, { modern: true });
  });
  afterAll(async () => {
    await kit.close();
  });

  it('resumes the call once and refuses the replay', async () => {
    const first = await call();
    expect(first.body?.result).toMatchObject({ resultType: 'input_required' });
    const retry = {
      requestState: first.body?.result?.requestState,
      inputResponses: { first: { action: 'accept', content: { text: 'a' } } },
    };
    const second = await call(retry);
    expect(second.body?.result).toMatchObject({ resultType: 'input_required' });
    const replays = await Promise.all([call(retry), call(retry)]);
    for (const replayed of replays)
      expect(replayed.body?.error).toEqual({
        code: -32602,
        message: 'requestState was already used; send the request again without it',
      });
    const done = await call({
      requestState: second.body?.result?.requestState,
      inputResponses: { second: { action: 'accept', content: { text: 'b' } } },
    });
    expect(done.body?.result?.content?.[0]?.text).toBe('done: a, b');
  });
});
