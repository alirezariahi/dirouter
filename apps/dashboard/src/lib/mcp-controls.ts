/**
 * Form helpers of the MCP tool controls page (epic 38): the toolset of a virtual server written one
 * tool per line, and comma-separated id lists.
 *
 *   github__create_issue
 *   github__create_issue as new_issue
 *   files__read as read_file : Reads one file of the project share
 */

export interface VirtualTool {
  serverId: string;
  tool: string;
  alias?: string;
  description?: string;
}

export interface ServerRef {
  id: string;
  slug: string;
}

const LINE =
  /^([a-z0-9][a-z0-9-]{0,40})__([^\s:]+)(?:\s+as\s+([A-Za-z0-9_.-]{1,128}))?(?:\s*:\s*(.+))?$/;

/** The toolset lines as API entries, or the first line that does not parse or names no server. */
export function parseToolset(
  text: string,
  servers: readonly ServerRef[],
): VirtualTool[] | { badLine: number } {
  const tools: VirtualTool[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    if (!line) continue;
    const match = LINE.exec(line);
    const server = match ? servers.find((s) => s.slug === match[1]) : undefined;
    if (!match || !server) return { badLine: i + 1 };
    const [, , tool = '', alias, description] = match;
    tools.push({
      serverId: server.id,
      tool,
      ...(alias ? { alias } : {}),
      ...(description?.trim() ? { description: description.trim() } : {}),
    });
  }
  return tools;
}

/** The toolset back as lines, for editing. */
export function formatToolset(
  tools: readonly VirtualTool[],
  servers: readonly ServerRef[],
): string {
  return tools
    .map((t) => {
      const slug = servers.find((s) => s.id === t.serverId)?.slug ?? t.serverId;
      return `${slug}__${t.tool}${t.alias ? ` as ${t.alias}` : ''}${t.description ? ` : ${t.description}` : ''}`;
    })
    .join('\n');
}

/** `a, b,,c` → `['a', 'b', 'c']`. */
export function idList(text: string): string[] {
  return [
    ...new Set(
      text
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}
