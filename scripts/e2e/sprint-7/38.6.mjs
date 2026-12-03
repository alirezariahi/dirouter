/**
 * Card 38.6: per-tool limits and prices. A tool limited to 3 calls a minute answers 429 on the
 * fourth; a priced tool's call is charged to a prepaid customer's wallet, appears in the request
 * log, the call log and the tool-cost report, and the ledger audit stays zero-sum.
 */
import assert from 'node:assert/strict';

import { published, request, sql, urls, waitFor } from '../harness.mjs';

export async function register({
  scenario,
  cleanups,
  org,
  TAG,
  key,
  customer,
  adjust,
  mcpServer,
  rpc,
  mcpCalls,
}) {
  await scenario(
    '38.6 a tool limited to 3 calls a minute per key answers 429 with Retry-After on the fourth',
    async () => {
      const server = await mcpServer('lim', `/mcp/lim${TAG}`);
      const caller = await key('limits', { mcpTools: [`${server.slug}__*`] });
      const limit = (
        await published(() =>
          org(
            'POST',
            'mcp/tool-limits',
            { tool: `${server.slug}__add`, keyId: caller.id, requestsPerMinute: 3 },
            201,
          ),
        )
      ).body;
      cleanups.push(() => org('DELETE', `mcp/tool-limits/${limit.id}`, undefined, null));
      const add = () =>
        rpc(caller.key, 'tools/call', { name: `${server.slug}__add`, arguments: { a: 1, b: 2 } });
      for (let i = 0; i < 3; i++) {
        const ok = await add();
        assert.equal(ok.body.result?.content?.[0]?.text, '3', ok.text);
      }
      const upstream = async () =>
        (await request(`${urls.mock}/__mcp/calls`, {}, 200)).body.filter(
          (c) => c.server === `lim${TAG}`,
        ).length;
      const before = await upstream();
      const limited = await add();
      assert.equal(limited.status, 429, limited.text);
      assert.ok(Number(limited.headers.get('retry-after')) > 0, 'Retry-After');
      assert.equal(limited.body.error.code, -32004);
      assert.equal(await upstream(), before, 'a limited call never reaches the server');
      // Other tools of the server are not limited.
      const echo = await rpc(caller.key, 'tools/call', {
        name: `${server.slug}__echo`,
        arguments: { text: 'free' },
      });
      assert.equal(echo.body.result?.content?.[0]?.text, 'free');
      const calls = await mcpCalls(caller.id, 5);
      assert.equal(calls.filter((c) => c.tool === 'add' && c.status === 'denied').length, 1);
    },
  );

  await scenario(
    '38.6 a priced tool call is charged to the prepaid wallet, logged and reported; the ledger stays zero-sum',
    async () => {
      const who = await customer('tools');
      const server = await mcpServer('paid', `/mcp/paid${TAG}`, {}, who.cust);
      const price = (
        await published(() =>
          who.cust(
            'POST',
            'mcp/tool-limits',
            { tool: `${server.slug}__echo`, priceUsd: '0.25' },
            201,
          ),
        )
      ).body;
      cleanups.push(() => who.cust('DELETE', `mcp/tool-limits/${price.id}`, undefined, null));
      const caller = await who.key('tools');
      const echo = (text) =>
        rpc(caller.key, 'tools/call', { name: `${server.slug}__echo`, arguments: { text } });

      // No credit yet: the priced call is refused before the server is called.
      const short = await echo('no credit');
      assert.equal(short.status, 402, short.text);
      // An unpriced tool of the same server is not.
      const free = await rpc(caller.key, 'tools/call', {
        name: `${server.slug}__add`,
        arguments: { a: 1, b: 1 },
      });
      assert.equal(free.body.result?.content?.[0]?.text, '2', free.text);

      await adjust(who.id, '5');
      const paid = await echo('paid call');
      assert.equal(paid.body.result?.content?.[0]?.text, 'paid call', paid.text);

      // The usage event: a request log row under mcp:<server>__<tool>, charged 0.25.
      const row = await waitFor('the tool call in the request log', async () => {
        const found = await sql(
          `SELECT id || '|' || inbound_api || '|' || requested_model || '|' || charge_usd FROM request_log WHERE api_key_id = '${caller.id}' AND requested_model LIKE 'mcp:%'`,
        );
        return found || undefined;
      });
      const [requestId, inbound, requested, charge] = row.split('\n')[0].split('|');
      assert.equal(inbound, 'mcp.tool');
      assert.equal(requested, `mcp:${server.slug}__echo`);
      assert.equal(Number(charge), 0.25);
      // The wallet debit, from the same usage, once the worker posted it.
      const debit = await waitFor('the wallet debit of the tool call', async () => {
        const amount = await sql(`SELECT e.amount_usd FROM wallet_entries e
          JOIN wallet_transactions t ON t.id = e.transaction_id
          JOIN wallets w ON w.id = e.wallet_id AND w.organization_id = '${who.id}'
          WHERE t.idempotency_key = 'usage:${requestId}'`);
        return amount || undefined;
      });
      assert.equal(Number(debit), -0.25);
      assert.equal(await who.balance(), 4.75);

      const logged = await mcpCalls(caller.id, 3, who.cust);
      const entry = logged.find((c) => c.tool === 'echo' && c.status === 'success');
      assert.equal(entry.costUsd, '0.25000000');
      const costs = (await who.cust('GET', 'mcp/tool-costs?days=1')).body;
      assert.match(JSON.stringify(costs), new RegExp(`${server.slug}__echo`));
    },
  );
}
