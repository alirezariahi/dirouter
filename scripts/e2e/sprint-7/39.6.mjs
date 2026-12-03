/* eslint-disable no-console */
/**
 * Card 39.6: a real coding tool. Claude Code runs non-interactively against the local gateway: its
 * model requests go to DiRouter (a model on the mock provider that answers with a call to the
 * gateway's MCP tool) and the gateway's /mcp endpoint is its only MCP server. The tool call must
 * show up in the gateway's MCP call log.
 *
 * Skipped when `claude` is not on PATH (CI). It never touches the user's own Claude Code: HOME and
 * CLAUDE_CONFIG_DIR point at a throwaway directory, the MCP server comes from a temporary
 * --mcp-config file, and telemetry and other non-essential traffic are off. ANTHROPIC_BASE_URL is
 * the local gateway, so nothing reaches Anthropic's API.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sql, urls, waitFor } from '../harness.mjs';

/** The Claude Code binary: E2E_CLAUDE_BIN, else `claude` on PATH. */
const CLAUDE = process.env.E2E_CLAUDE_BIN ?? 'claude';

const run = (args, options) =>
  new Promise((done) => {
    execFile(CLAUDE, args, options, (error, stdout, stderr) => {
      done({ code: error ? (error.code ?? 1) : 0, stdout, stderr, error });
    });
  });

export async function register({
  scenario,
  cleanups,
  TAG,
  key,
  mcpServer,
  privateModel,
  mcpCalls,
  skip,
}) {
  await scenario(
    '39.6 Claude Code (real coding tool) calls a tool through the gateway MCP endpoint',
    async () => {
      const version = await run(['--version'], { timeout: 30_000 });
      if (version.code !== 0) skip(`Claude Code CLI is not on PATH (${CLAUDE})`);
      const server = await mcpServer('cc', `/mcp/cc${TAG}`);
      const caller = await key('claude-code', { mcpTools: [`${server.slug}__*`] });
      // Claude Code names the gateway's tool mcp__<server name>__<tool>.
      const tool = `mcp__dirouter__${server.slug}__echo`;
      const input = Buffer.from(JSON.stringify({ text: `hello from claude code ${TAG}` })).toString(
        'base64url',
      );
      // Claude Code sends Anthropic beta flags (context management among them) together with the
      // fields that need them; the providers let the client's flags through (`allowedBetas`), as
      // an operator serving Claude Code sets them up. Without it the provider refuses the request.
      const betas = { allowedBetas: ['*'] };
      const { slug } = await privateModel('cc', {
        type: 'anthropic',
        secret: `mock:tool=${tool},tool_input_b64=${input}`,
        upstream: 'claude-s7-coder',
        providerOptions: betas,
      });
      // The background model (titles, summaries) answers with plain text.
      const fast = await privateModel('ccfast', {
        type: 'anthropic',
        upstream: 'claude-s7-fast',
        providerOptions: betas,
      });

      const dir = await mkdtemp(join(tmpdir(), 'dirouter-s7-claude-'));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      const mcpConfig = join(dir, 'mcp.json');
      await writeFile(
        mcpConfig,
        JSON.stringify({
          mcpServers: {
            dirouter: {
              type: 'http',
              url: `${urls.gateway}/mcp`,
              headers: { Authorization: `Bearer ${caller.key}` },
            },
          },
        }),
      );
      const args = [
        '-p',
        'Use the dirouter echo tool to say hello, then stop.',
        '--model',
        slug,
        '--mcp-config',
        mcpConfig,
        '--strict-mcp-config',
        '--allowedTools',
        tool,
        '--max-turns',
        '2',
        '--output-format',
        'json',
      ];
      // A clean environment: nothing of the user's own Claude Code or Anthropic settings.
      const env = {
        // Only the search path and the locale are inherited.
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => name === 'PATH' || name === 'LANG'),
        ),
        HOME: dir,
        TMPDIR: dir,
        CLAUDE_CONFIG_DIR: join(dir, 'config'),
        ANTHROPIC_BASE_URL: urls.gateway,
        ANTHROPIC_API_KEY: caller.key,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: fast.slug,
        ANTHROPIC_SMALL_FAST_MODEL: fast.slug,
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        // No extended thinking: Claude Code then sends no clear_thinking edit, which the mock lacks.
        MAX_THINKING_TOKENS: '0',
      };
      const result = await run(args, { cwd: dir, env, timeout: 180_000 });
      console.log(`     claude ${version.stdout.trim()}; exit ${String(result.code)}`);
      console.log(
        `     command: ${Object.entries(env)
          .filter(([k]) => k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE_CODE'))
          .map(([k, v]) => `${k}=${k === 'ANTHROPIC_API_KEY' ? '<virtual key>' : v}`)
          .join(' ')} claude ${args.map((a) => (a.includes(' ') ? `'${a}'` : a)).join(' ')}`,
      );
      console.log(`     output: ${(result.stdout || result.stderr).trim().slice(0, 500)}`);

      // Claude Code's model requests reached DiRouter with the virtual key.
      // The worker writes the request log a moment after the answers.
      const requests = await waitFor('the model requests in the request log', async () => {
        const rows = await sql(
          `SELECT coalesce(requested_model, '') || ':' || http_status FROM request_log WHERE api_key_id = '${caller.id}' ORDER BY created_at`,
        );
        return rows.includes(':') ? rows : undefined;
      }).catch(() => '');
      console.log(`     model requests (model:status): ${requests.split('\n').join(', ')}`);
      assert.ok(requests.includes(`${slug}:200`), `Claude Code asked ${slug}: ${requests}`);
      // And it ran the tool the model asked for through the gateway.
      const calls = await mcpCalls(caller.id, 1);
      console.log(
        `     MCP calls: ${calls.map((c) => `${c.tool}(${JSON.stringify(c.arguments)}):${c.status}`).join(', ')}`,
      );
      const echo = calls.find((c) => c.tool === 'echo');
      assert.ok(echo, 'the echo call is in the gateway MCP call log');
      assert.equal(echo.status, 'success');
      assert.deepEqual(echo.arguments, { text: `hello from claude code ${TAG}` });
    },
  );
}
