/**
 * Card 38.5: human approval of sensitive MCP tool calls. A call an `approval` policy marks waits
 * for an approver and reaches the server only once approved; a rejection and a passed deadline
 * refuse it; the decision and the expiry are in the audit log with the approver and the time.
 */
import assert from 'node:assert/strict';

import { published, request, urls, waitFor } from '../harness.mjs';

export async function register({
  scenario,
  cleanups,
  org,
  TAG,
  operatorId,
  key,
  member,
  mcpServer,
  rpc,
}) {
  let setup;
  async function prepared() {
    if (setup) return setup;
    const server = await mcpServer('appr', `/mcp/appr${TAG}`);
    const caller = await key('approval', { mcpTools: [`${server.slug}__*`] });
    // The key is the operator's, so its calls are made for the operator: another member decides
    // them (four eyes, card 38.5).
    const approver = await member('ADMIN');
    const policy = (
      await published(() =>
        org(
          'POST',
          'mcp/policies',
          {
            name: `Echo needs a human ${server.slug}`,
            effect: 'approval',
            condition: `tool.full_name == '${server.slug}__echo'`,
            approvalTimeoutSeconds: 60,
          },
          201,
        ),
      )
    ).body;
    cleanups.push(() => org('DELETE', `mcp/policies/${policy.id}`, undefined, null));
    setup = { server, caller, policy, approver };
    return setup;
  }

  /** Calls the sensitive tool without waiting, and the pending approval it created. */
  async function sensitiveCall(text) {
    const { server, caller } = await prepared();
    const answer = rpc(caller.key, 'tools/call', {
      name: `${server.slug}__echo`,
      arguments: { text },
    });
    // The held call may outlive a failed wait below; its rejection must not end the run.
    answer.catch(() => undefined);
    const pending = await waitFor('the approval in the inbox', async () => {
      const list = (await org('GET', 'mcp/approvals?status=pending')).body;
      return list.find((a) => a.apiKeyId === caller.id && a.arguments?.text === text);
    });
    return { answer, pending };
  }

  /** Echo calls the fake server received from this run's server. */
  const upstreamEchoes = async () =>
    (await request(`${urls.mock}/__mcp/calls`, {}, 200)).body.filter(
      (c) => c.server === `appr${TAG}` && c.tool === 'echo',
    ).length;

  await scenario(
    '38.5 a sensitive call waits for an approver and runs only once approved',
    async () => {
      const { policy, approver } = await prepared();
      const before = await upstreamEchoes();
      const { answer, pending } = await sensitiveCall(`deploy ${TAG}`);
      assert.equal(pending.policyId, policy.id);
      assert.equal(pending.status, 'pending');
      assert.equal(await upstreamEchoes(), before, 'the server is not called before approval');
      // Whoever the call is made for cannot decide it.
      const own = await org('POST', `mcp/approvals/${pending.id}/approve`, {}, null);
      assert.equal(own.response.status, 403, own.text);
      const decided = (
        await approver.org('POST', `mcp/approvals/${pending.id}/approve`, { comment: 'go ahead' })
      ).body;
      assert.equal(decided.status, 'approved');
      const result = await answer;
      assert.equal(result.body.result?.content?.[0]?.text, `deploy ${TAG}`, result.text);
      assert.equal(await upstreamEchoes(), before + 1);
      const audit = (await org('GET', 'audit?action=mcp_approval.approved&limit=20')).body.items;
      const entry = audit.find((a) => a.targetId === pending.id);
      assert.ok(entry, 'mcp_approval.approved in the audit log');
      assert.equal(entry.actorUserId, approver.id);
      assert.notEqual(entry.actorUserId, operatorId);
      assert.ok(entry.createdAt, 'with the time');
    },
  );

  await scenario(
    '38.5 a rejected call is refused with the comment; a late decision answers 409',
    async () => {
      const { approver } = await prepared();
      const { answer, pending } = await sensitiveCall(`drop ${TAG}`);
      await approver.org('POST', `mcp/approvals/${pending.id}/reject`, { comment: 'not today' });
      const result = await answer;
      assert.equal(result.body.error?.code, -32003, result.text);
      assert.match(result.body.error.message, /not today/);
      const late = await approver.org('POST', `mcp/approvals/${pending.id}/approve`, {}, null);
      assert.equal(late.response.status, 409, late.text);
      const audit = (await org('GET', 'audit?action=mcp_approval.rejected&limit=20')).body.items;
      assert.ok(audit.some((a) => a.targetId === pending.id));
    },
  );

  await scenario(
    '38.5 a call nobody approves is refused after its deadline and the expiry is audited',
    async () => {
      const { server, caller, policy, approver } = await prepared();
      // The API's shortest deadline.
      await published(() =>
        org('PATCH', `mcp/policies/${policy.id}`, { approvalTimeoutSeconds: 10 }),
      );
      const before = await upstreamEchoes();
      const started = Date.now();
      const text = `late ${TAG}`;
      // First what the gateway does on its own: hold the call, then refuse it at the deadline.
      const result = await rpc(caller.key, 'tools/call', {
        name: `${server.slug}__echo`,
        arguments: { text },
      });
      assert.equal(result.body.error?.code, -32003, result.text);
      assert.match(result.body.error.message, /not approved before the deadline/);
      assert.ok(Date.now() - started >= 9_500, 'refused at the deadline, not before');
      assert.equal(await upstreamEchoes(), before, 'never forwarded');
      // Then the inbox and the audit log, which the worker fills from the gateway's events.
      const pending = await waitFor('the expired request in the inbox', async () =>
        (await org('GET', 'mcp/approvals?status=expired')).body.find(
          (a) => a.apiKeyId === caller.id && a.arguments?.text === text,
        ),
      );
      const late = await approver.org('POST', `mcp/approvals/${pending.id}/approve`, {}, null);
      assert.equal(late.response.status, 409, late.text);
      const expired = await waitFor('mcp_approval.expired in the audit log', async () =>
        (await org('GET', 'audit?action=mcp_approval.expired&limit=50')).body.items.find(
          (a) => a.targetId === pending.id,
        ),
      );
      assert.equal(expired.actorUserId ?? null, null, 'an expiry has no actor');
    },
  );
}
