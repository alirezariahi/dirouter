/**
 * A long Claude Code session as Anthropic Messages requests (card 43.2): the system prompt and the
 * tool definitions Claude Code sends, then rounds of reading files, running commands, searching
 * and editing, each answered by a tool result of realistic size (source files of a few hundred
 * lines, test runner output, grep hits). Deterministic, so measured token counts are repeatable.
 *
 * `sessionRequests(n)` returns the request of every turn of an `n`-round session: each one resends
 * the whole history so far, as a coding agent does.
 */

const SYSTEM = [
  'You are Claude Code, an interactive CLI tool that helps users with software engineering tasks.',
  'Use the instructions below and the tools available to you to assist the user.',
  'IMPORTANT: Refuse to write code or explain code that may be used maliciously.',
  '# Tone and style',
  'You should be concise, direct, and to the point. Your responses can use GitHub-flavored markdown.',
  '# Following conventions',
  'When making changes to files, first understand the file’s code conventions. Mimic code style,',
  'use existing libraries and utilities, and follow existing patterns.',
  '# Doing tasks',
  'Use the available search tools to understand the codebase and the user’s query. Implement the',
  'solution using all tools available to you. Verify the solution if possible with tests.',
  '# Tool usage policy',
  'When doing file search, prefer to use the Task tool in order to reduce context usage.',
  'You have the capability to call multiple tools in a single response.',
  '<env>Working directory: /home/dev/shop-api; Is directory a git repo: Yes; Platform: linux</env>',
]
  .join('\n')
  .repeat(3);

const TOOLS = [
  {
    name: 'Read',
    description: 'Reads a file from the local filesystem. Returns at most 2000 lines.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'The absolute path to the file to read' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'Bash',
    description: 'Executes a given bash command in a persistent shell session with a timeout.',
    input_schema: {
      type: 'object',
      properties: { command: { type: 'string' }, timeout: { type: 'number' } },
      required: ['command'],
    },
  },
  {
    name: 'Grep',
    description: 'A powerful search tool built on ripgrep. Supports full regex syntax.',
    input_schema: {
      type: 'object',
      properties: { pattern: { type: 'string' }, path: { type: 'string' } },
      required: ['pattern'],
    },
  },
  {
    name: 'Edit',
    description: 'Performs exact string replacements in files.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  },
];

const MODULES = ['orders', 'payments', 'inventory', 'customers', 'shipping', 'invoices', 'auth'];

/** A TypeScript source file of `lines` lines, numbered the way the Read tool returns it. */
function sourceFile(module: string, lines: number): string {
  const out: string[] = [];
  for (let i = 1; i <= lines; i++) {
    const body =
      i % 25 === 1
        ? `export async function ${module}Handler${String(i)}(req: Request, res: Response) {`
        : i % 25 === 0
          ? '}'
          : i % 5 === 0
            ? `  const ${module}${String(i)} = await db.${module}.findMany({ where: { id: req.params.id } });`
            : `  if (!req.body?.field${String(i)}) throw new ValidationError('field${String(i)} is required');`;
    out.push(`${String(i).padStart(6)}\t${body}`);
  }
  return out.join('\n');
}

/** Output of the test runner with a few failures. */
function testOutput(round: number): string {
  const lines = [`> vitest run (round ${String(round)})`, ''];
  for (let i = 0; i < 60; i++)
    lines.push(
      i % 12 === 0
        ? ` ✗ src/${MODULES[i % MODULES.length] ?? 'x'}.test.ts > handles case ${String(i)}\n   AssertionError: expected 400 to be 200\n    at src/${MODULES[i % MODULES.length] ?? 'x'}.ts:${String(40 + i)}:11`
        : ` ✓ src/${MODULES[i % MODULES.length] ?? 'x'}.test.ts > handles case ${String(i)} (${String(3 + (i % 9))} ms)`,
    );
  lines.push(
    '',
    ' Test Files  2 failed | 12 passed (14)',
    '      Tests  5 failed | 55 passed (60)',
  );
  return lines.join('\n');
}

function grepOutput(module: string): string {
  return Array.from(
    { length: 40 },
    (_, i) =>
      `src/${MODULES[i % MODULES.length] ?? 'x'}/${module}.service.ts:${String(10 + i * 3)}:  await this.${module}Repository.save(entity${String(i)});`,
  ).join('\n');
}

type Block = Record<string, unknown>;
interface Message {
  role: 'user' | 'assistant';
  content: string | Block[];
}

/** One round: what the assistant said and called, and the tool's result. */
function round(i: number): { call: Block; text: string; result: string } {
  const module = MODULES[i % MODULES.length] ?? 'orders';
  const id = `toolu_${String(i).padStart(4, '0')}`;
  switch (i % 4) {
    case 0:
      return {
        text: `Let me read the ${module} handler.`,
        call: {
          type: 'tool_use',
          id,
          name: 'Read',
          input: { file_path: `/home/dev/shop-api/src/${module}/handler.ts` },
        },
        result: sourceFile(module, 220),
      };
    case 1:
      return {
        text: 'Running the tests to see what fails.',
        call: { type: 'tool_use', id, name: 'Bash', input: { command: 'pnpm vitest run' } },
        result: testOutput(i),
      };
    case 2:
      return {
        text: `Searching for the ${module} repository calls.`,
        call: { type: 'tool_use', id, name: 'Grep', input: { pattern: `${module}Repository` } },
        result: grepOutput(module),
      };
    default:
      return {
        text: 'Fixing the validation.',
        call: {
          type: 'tool_use',
          id,
          name: 'Edit',
          input: {
            file_path: `/home/dev/shop-api/src/${module}/handler.ts`,
            old_string: "throw new ValidationError('field is required')",
            new_string: 'throw new ValidationError(`${field} is required`)',
          },
        },
        result: `The file /home/dev/shop-api/src/${module}/handler.ts has been updated.`,
      };
  }
}

/** The request Claude Code sends at each turn of an `rounds`-round session. */
export function sessionRequests(
  rounds: number,
  model = 'claude-sonnet',
): Record<string, unknown>[] {
  const messages: Message[] = [
    {
      role: 'user',
      content: 'The order and payment endpoints return 400 for valid input. Find and fix it.',
    },
  ];
  const requests: Record<string, unknown>[] = [];
  for (let i = 0; i < rounds; i++) {
    const r = round(i);
    messages.push({ role: 'assistant', content: [{ type: 'text', text: r.text }, r.call] });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: r.call.id, content: r.result }],
    });
    requests.push({
      model,
      max_tokens: 4_096,
      system: SYSTEM,
      tools: TOOLS,
      messages: structuredClone(messages),
    });
  }
  return requests;
}
