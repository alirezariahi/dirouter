/**
 * A modern (2026-07-28) MCP server (card 38.3) for the gateway's tests: POST /mcp-modern/:name.
 *
 * Stateless, no `initialize`: every request must carry `_meta` (protocol version, client
 * capabilities) and the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers, or it is
 * refused as the transport spec says (400 with HeaderMismatch / UnsupportedProtocolVersion /
 * Invalid params). `server/discover` answers with the supported versions; an `initialize` gets an
 * error naming them.
 *
 * Tools: `echo`; `confirm` and `summarize` ask the client the MRTR way (an `input_required` result
 * with an elicitation or sampling request and a `requestState`, finished by the retry carrying
 * `inputResponses`), and refuse with MissingRequiredClientCapability when the client did not
 * declare elicitation or sampling; `twice` asks two questions in two rounds (`first`, then
 * `second`) and echoes what both answers carried; `region` has an `x-mcp-header` parameter whose header must match
 * the argument. Resource `mock://readme`; an unknown resource is -32602. A name ending in `-sse`
 * answers over SSE. GET /__mcp-modern/calls lists the requests with their headers.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { confirmRequest, interactiveResult, summarizeRequest } from './mcp.js';

const VERSION = '2026-07-28';
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPS = 'io.modelcontextprotocol/clientCapabilities';

interface Rpc {
  jsonrpc: '2.0';
  id?: string | number;
  method: string;
  params?: Record<string, unknown> & {
    name?: string;
    uri?: string;
    arguments?: Record<string, unknown>;
    inputResponses?: Record<string, Record<string, unknown>>;
    requestState?: string;
    _meta?: Record<string, unknown>;
  };
}

const TOOLS = [
  {
    name: 'echo',
    description: 'Returns the text it was given',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'confirm',
    description: 'Asks the user to confirm an action (MRTR elicitation)',
    inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
  },
  {
    name: 'summarize',
    description: "Summarizes a text with the client's model (MRTR sampling)",
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  },
  {
    name: 'twice',
    description: 'Asks the user twice, in two MRTR rounds, then echoes both answers',
    inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
  },
  {
    name: 'region',
    description: 'Answers with the region it was routed to',
    inputSchema: {
      type: 'object',
      properties: { region: { type: 'string', 'x-mcp-header': 'Region' } },
      required: ['region'],
    },
  },
];

class RpcError extends Error {
  constructor(
    readonly status: number,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

const text = (value: string) => ({ content: [{ type: 'text', text: value }] });
const decode = (value: string | undefined) => {
  const match = /^=\?base64\?(.*)\?=$/.exec(value ?? '');
  return match ? Buffer.from(match[1] ?? '', 'base64').toString('utf8') : value;
};

export function registerModernMcp(app: FastifyInstance): void {
  const calls: { server: string; method: string; headers: Record<string, string> }[] = [];

  function check(req: FastifyRequest, message: Rpc): Record<string, unknown> {
    if (message.method === 'initialize')
      throw new RpcError(
        400,
        -32601,
        `This server speaks ${VERSION} only; initialize is not supported`,
      );
    const meta = message.params?._meta ?? {};
    const version = meta[META_VERSION];
    if (typeof version !== 'string') throw new RpcError(400, -32602, 'Missing protocol version');
    if (version !== VERSION)
      throw new RpcError(400, -32022, 'Unsupported protocol version', {
        supported: [VERSION],
        requested: version,
      });
    if (req.headers['mcp-protocol-version'] !== version)
      throw new RpcError(400, -32020, 'Header mismatch: MCP-Protocol-Version');
    if (req.headers['mcp-method'] !== message.method)
      throw new RpcError(400, -32020, 'Header mismatch: Mcp-Method');
    if (['tools/call', 'prompts/get', 'resources/read'].includes(message.method)) {
      const name = message.method === 'resources/read' ? message.params?.uri : message.params?.name;
      const header = req.headers['mcp-name'];
      if (decode(typeof header === 'string' ? header : undefined) !== name)
        throw new RpcError(400, -32020, 'Header mismatch: Mcp-Name');
    }
    const caps = meta[META_CAPS];
    if (typeof caps !== 'object' || caps === null)
      throw new RpcError(400, -32602, 'Missing client capabilities');
    return caps as Record<string, unknown>;
  }

  function callTool(req: FastifyRequest, message: Rpc, caps: Record<string, unknown>) {
    const tool = message.params?.name ?? '';
    const args = message.params?.arguments ?? {};
    const responses = message.params?.inputResponses;
    if (tool === 'echo') return text(String(args.text));
    if (tool === 'region') {
      const header = req.headers['mcp-param-region'];
      if (decode(typeof header === 'string' ? header : undefined) !== args.region)
        throw new RpcError(400, -32020, 'Header mismatch: Mcp-Param-Region');
      return text(`routed to ${String(args.region)}`);
    }
    if (tool === 'twice') {
      if (!('elicitation' in caps))
        throw new RpcError(400, -32021, 'Missing required client capability: elicitation', {
          requiredCapabilities: { elicitation: {} },
        });
      const action = typeof args.action === 'string' ? args.action : 'go';
      const state = (round: number, carried: string[]) =>
        Buffer.from(JSON.stringify({ tool, args, round, carried })).toString('base64url');
      const said = (answer: Record<string, unknown> | undefined) => {
        const content = answer?.content as Record<string, unknown> | undefined;
        if (typeof content?.text === 'string') return content.text;
        return typeof answer?.action === 'string' ? answer.action : '';
      };
      const ask = (key: string, round: number, carried: string[]) => ({
        resultType: 'input_required',
        inputRequests: {
          [key]: { method: 'elicitation/create', params: confirmRequest(`${action} (${key})`) },
        },
        requestState: state(round, carried),
      });
      const first = responses?.first;
      const second = responses?.second;
      const given = message.params?.requestState;
      if (second && given) {
        const carried =
          (
            JSON.parse(Buffer.from(given, 'base64url').toString()) as {
              carried?: string[];
            }
          ).carried ?? [];
        if (given === state(2, carried))
          return text(`done: ${[...carried, said(second)].join(', ')}`);
      }
      if (first && given === state(1, [])) return ask('second', 2, [said(first)]);
      return ask('first', 1, []);
    }
    if (tool === 'confirm' || tool === 'summarize') {
      const capability = tool === 'confirm' ? 'elicitation' : 'sampling';
      // The state proves the retry belongs to the first request (a real server would sign it).
      const state = Buffer.from(JSON.stringify({ tool, args })).toString('base64url');
      const answer = responses?.answer;
      if (answer && message.params?.requestState === state) return interactiveResult(tool, answer);
      if (!(capability in caps))
        throw new RpcError(400, -32021, `Missing required client capability: ${capability}`, {
          requiredCapabilities: { [capability]: {} },
        });
      return {
        resultType: 'input_required',
        inputRequests: {
          answer:
            tool === 'confirm'
              ? {
                  method: 'elicitation/create',
                  params: confirmRequest(typeof args.action === 'string' ? args.action : 'go'),
                }
              : {
                  method: 'sampling/createMessage',
                  params: summarizeRequest(typeof args.text === 'string' ? args.text : ''),
                },
        },
        requestState: state,
      };
    }
    throw new RpcError(200, -32602, `Unknown tool: ${tool}`);
  }

  function answer(req: FastifyRequest, message: Rpc, caps: Record<string, unknown>): unknown {
    switch (message.method) {
      case 'server/discover':
        return {
          supportedVersions: [VERSION],
          capabilities: { tools: {}, resources: {} },
          ttlMs: 60_000,
          cacheScope: 'public',
        };
      case 'tools/list':
        return { tools: TOOLS, ttlMs: 30_000, cacheScope: 'public' };
      case 'tools/call':
        return callTool(req, message, caps);
      case 'resources/list':
        return {
          resources: [{ uri: 'mock://readme', name: 'readme', mimeType: 'text/plain' }],
          ttlMs: 30_000,
          cacheScope: 'public',
        };
      case 'resources/read':
        if (message.params?.uri !== 'mock://readme')
          throw new RpcError(200, -32602, `Resource not found: ${message.params?.uri ?? ''}`);
        return {
          contents: [{ uri: 'mock://readme', mimeType: 'text/plain', text: 'modern readme' }],
          ttlMs: 30_000,
          cacheScope: 'public',
        };
      default:
        throw new RpcError(404, -32601, `Method not found: ${message.method}`);
    }
  }

  app.post<{ Params: { name: string }; Body: Rpc }>(
    '/mcp-modern/:name',
    async (req, reply: FastifyReply) => {
      const message = req.body;
      calls.push({
        server: req.params.name,
        method: message.method,
        headers: Object.fromEntries(
          Object.entries(req.headers).filter(
            (e): e is [string, string] =>
              (e[0].startsWith('mcp-') || e[0] === 'authorization') && typeof e[1] === 'string',
          ),
        ),
      });
      if (message.id === undefined) return reply.status(202).send();
      let status = 200;
      let body: unknown;
      try {
        const caps = check(req, message);
        const result = answer(req, message, caps) as Record<string, unknown>;
        body = {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            resultType: 'complete',
            ...result,
            _meta: {
              'io.modelcontextprotocol/serverInfo': {
                name: `modern-${req.params.name}`,
                version: '1.0.0',
              },
            },
          },
        };
      } catch (error) {
        if (!(error instanceof RpcError)) throw error;
        status = error.status;
        body = {
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: error.code,
            message: error.message,
            ...(error.data !== undefined ? { data: error.data } : {}),
          },
        };
      }
      if (!req.params.name.endsWith('-sse') || status !== 200)
        return reply.status(status).send(body);
      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      reply.raw.write(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`,
      );
      reply.raw.end(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
      return reply;
    },
  );

  app.get('/__mcp-modern/calls', () => calls);
}
