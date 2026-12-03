/* eslint-disable no-console */
/**
 * Card 43.2: provider-side context editing for the keys of an agent profile. The gateway adds
 * Anthropic's `clear_tool_uses_20250919` configuration (and the beta flag) for a profile key on a
 * Claude model, leaves a request that has its own configuration alone, and retries once without
 * it when the provider refuses it. The mock clears old tool results the way Anthropic documents.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { published, request, urls, waitFor } from '../harness.mjs';

export async function register({
  scenario,
  cleanups,
  org,
  PROJECT,
  TAG,
  key,
  privateModel,
  mockStats,
}) {
  /** An agent profile with context editing and a key set up from it. */
  async function profileWithKey(label, mainModel, fastModel) {
    const profile = (
      await org(
        'POST',
        'agent-profiles',
        {
          name: `S7 ${label} ${TAG}`,
          tool: 'claude-code',
          mainModel,
          ...(fastModel ? { fastModel } : {}),
          options: {
            contextEditing: { enabled: true, triggerInputTokens: 1000, keepToolUses: 1 },
          },
        },
        201,
      )
    ).body;
    cleanups.push(() => org('DELETE', `agent-profiles/${profile.id}`, undefined, null));
    const made = (
      await published(() =>
        org('POST', `agent-profiles/${profile.id}/setup`, { projectId: PROJECT }, 201),
      )
    ).body;
    cleanups.push(() => org('POST', `keys/${made.keyId}/revoke`, undefined, null));
    return { profile, key: made.key, keyId: made.keyId };
  }

  let setup;
  async function prepared() {
    if (setup) return setup;
    // A provider that refuses the field, and one that lets the client's own beta flag through.
    const refusing = await privateModel('nocm', {
      type: 'anthropic',
      secret: 'mock:no_context_management',
      upstream: 'claude-s7-nocm',
    });
    const ownBeta = await privateModel('ownbeta', {
      type: 'anthropic',
      upstream: 'claude-s7-own',
      providerOptions: { allowedBetas: ['context-management-2025-06-27'] },
    });
    const main = await profileWithKey('long sessions', 'mock/claude');
    const other = await profileWithKey('edge cases', refusing.slug, ownBeta.slug);
    const plain = await key('no-profile');
    setup = {
      profile: main.profile,
      profileKey: main.key,
      edgeKey: other.key,
      refusing: refusing.slug,
      ownBeta: ownBeta.slug,
      plain,
    };
    return setup;
  }

  /** An Anthropic Messages conversation with three Read tool rounds of ~6000 characters each. */
  const session = (model, marker, extra = {}) => {
    const messages = [{ role: 'user', content: `${marker} fix the failing test` }];
    for (let i = 1; i <= 3; i++) {
      messages.push({
        role: 'assistant',
        content: [{ type: 'tool_use', id: `toolu_${String(i)}`, name: 'Read', input: { i } }],
      });
      messages.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: `toolu_${String(i)}`,
            content: `file ${String(i)}\n${'const x = 1;\n'.repeat(450)}`,
          },
        ],
      });
    }
    return { model, max_tokens: 64, messages, ...extra };
  };

  const messages = (raw, body, headers = {}) =>
    request(`${urls.gateway}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${raw}`,
        'anthropic-version': '2023-06-01',
        ...headers,
      },
      body: JSON.stringify(body),
    });

  /** Bodies the mock received that contain `marker`, oldest first. */
  const upstream = async (marker) =>
    (await mockStats()).last.filter((b) => JSON.stringify(b).includes(marker));

  await scenario(
    '43.2 a profile key gets clear_tool_uses on a Claude model; the mock clears old tool results',
    async () => {
      const { profileKey, plain } = await prepared();
      const marker = `ce-${randomUUID()}`;
      const answer = await messages(profileKey, session('mock/claude', marker));
      assert.equal(answer.response.status, 200, answer.text);
      const sent = (await upstream(marker)).at(-1);
      assert.deepEqual(sent.context_management, {
        edits: [
          {
            type: 'clear_tool_uses_20250919',
            trigger: { type: 'input_tokens', value: 1000 },
            keep: { type: 'tool_uses', value: 1 },
          },
        ],
      });
      // Without the profile nothing is added.
      const other = `ce-plain-${randomUUID()}`;
      const unedited = await messages(plain.key, session('mock/claude', other));
      assert.equal(unedited.response.status, 200, unedited.text);
      assert.equal((await upstream(other)).at(-1).context_management, undefined);
      // The mock refuses the field without the beta flag, so the gateway sent it too; it cleared
      // the two oldest tool results, so the edited prompt counts far fewer input tokens.
      const withEditing = answer.body.usage.input_tokens;
      const without = unedited.body.usage.input_tokens;
      console.log(`     input tokens: ${String(without)} without, ${String(withEditing)} with`);
      assert.ok(withEditing < without / 2, `${String(withEditing)} < ${String(without)} / 2`);

      // An OpenAI-format client of the same key gets it too.
      const openai = `ce-openai-${randomUUID()}`;
      const chat = await request(`${urls.gateway}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${profileKey}` },
        body: JSON.stringify({
          model: 'mock/claude',
          max_tokens: 16,
          messages: [
            { role: 'user', content: openai },
            ...[1, 2, 3].flatMap((i) => [
              {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: `c${String(i)}`,
                    type: 'function',
                    function: { name: 'Read', arguments: '{}' },
                  },
                ],
              },
              { role: 'tool', tool_call_id: `c${String(i)}`, content: 'x '.repeat(3000) },
            ]),
          ],
        }),
      });
      assert.equal(chat.response.status, 200, chat.text);
      assert.ok((await upstream(openai)).at(-1).context_management, 'added for OpenAI format');
    },
  );

  await scenario(
    '43.2 a request with its own context_management is left exactly as it is',
    async () => {
      const { edgeKey, ownBeta } = await prepared();
      const marker = `ce-own-${randomUUID()}`;
      const own = {
        edits: [{ type: 'clear_tool_uses_20250919', keep: { type: 'tool_uses', value: 2 } }],
      };
      // The provider lets the client's beta flag through (`allowedBetas`), as it must for a
      // client that sends the field itself.
      const answer = await messages(
        edgeKey,
        session(ownBeta, marker, { context_management: own }),
        { 'anthropic-beta': 'context-management-2025-06-27' },
      );
      assert.equal(answer.response.status, 200, answer.text);
      assert.deepEqual((await upstream(marker)).at(-1).context_management, own);
    },
  );

  await scenario(
    '43.2 a provider that refuses the field gets the same attempt once more without it',
    async () => {
      const { edgeKey, refusing } = await prepared();
      const marker = `ce-refused-${randomUUID()}`;
      const answer = await messages(edgeKey, session(refusing, marker));
      assert.equal(answer.response.status, 200, answer.text);
      const bodies = await upstream(marker);
      assert.equal(bodies.length, 2, 'one retry');
      assert.ok(bodies[0].context_management, 'first with the configuration');
      assert.equal(bodies[1].context_management, undefined, 'then without');
    },
  );

  await scenario('43.2 turning the profile option off reaches its existing keys', async () => {
    const { profile, profileKey } = await prepared();
    await published(() =>
      org('PATCH', `agent-profiles/${profile.id}`, {
        options: { contextEditing: { enabled: false } },
      }),
    );
    await waitFor('the gateway to stop adding context management', async () => {
      const marker = `ce-off-${randomUUID()}`;
      const answer = await messages(profileKey, session('mock/claude', marker));
      assert.equal(answer.response.status, 200, answer.text);
      return (await upstream(marker)).at(-1).context_management === undefined;
    });
  });
}
