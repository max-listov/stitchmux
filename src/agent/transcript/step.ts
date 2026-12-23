import { z } from 'zod';
import type { ChangedFile } from './changedFiles.ts';

/**
 * What a tool call does, whichever runtime made it. Every runtime names its tools its own way;
 * this is the one place that knows the names, and it is published with the call, so that no reader
 * of a conversation keeps a list of its own. Pure and browser-safe.
 */
export const StepKindSchema = z.enum([
  'command',
  'edit',
  'read',
  'search',
  'web',
  'agent',
  'plan',
  'question',
  'server',
  'other',
]);
export type StepKind = z.infer<typeof StepKindSchema>;

export const StepSchema = z.object({
  kind: StepKindSchema.describe(
    'command: a shell command. edit: a file written or changed. read: a file or picture looked at. search: files searched or listed. web: a search or a page on the web. agent: another agent started or written to. plan: the plan or the list of tasks. question: the user asked. server: a tool of an MCP server. other: none of these',
  ),
  /** The file of an `edit` or a `read`, the server of a `server` step; null when it names none. */
  subject: z.string().nullable(),
});
export type Step = z.infer<typeof StepSchema>;

/** In order: a name is taken by the first rule it fits. */
const RULES: ReadonlyArray<readonly [StepKind, RegExp]> = [
  ['server', /^mcp__|^mcpToolCall$/i],
  ['question', /^(?:AskUserQuestion|request_user_input|question|ask_question)$/i],
  ['plan', /todo|^(?:enter|exit)_?plan|update_plan|^Task(?:Create|Update|Get|List)$/i],
  [
    'agent',
    /^(?:Agent|Task|SendMessage|Workflow|ListAgents)$|sub_?agent|collabAgent|^(?:run|spawn|send_input_to)_?(?:agent|swarm)/i,
  ],
  [
    'edit',
    /^(?:Edit|MultiEdit|NotebookEdit|Write$|apply_patch|patch|str_replace|create_file|fileChange|(?:multi_)?replace_file|write_(?:to_)?file|edit_file)/i,
  ],
  ['web', /^web_?(?:search|fetch)|^search_web|^read_url|^browser|^fetch/i],
  [
    'command',
    /^(?:Bash|KillShell|Monitor$|shell|local_shell|exec|run_command|run_shell|run$|command|terminal|write_stdin|send_command_input)/i,
  ],
  ['search', /^(?:Grep|Glob|LS$|find|list|search|ToolSearch$|codebase_search)|_search$/i],
  ['read', /^(?:Read|NotebookRead|view|cat$|image_?view)/i],
];

export function stepKind(tool: string): StepKind {
  return RULES.find(([, names]) => names.test(tool))?.[0] ?? 'other';
}

/** A tool that writes a file whole instead of changing a part of it. */
export const writesWhole = (tool: string): boolean =>
  /^(?:Write$|create_file|write_(?:to_)?file)/i.test(tool);

const PATH_KEYS = [
  'file_path',
  'notebook_path',
  'path',
  'filePath',
  'AbsolutePath',
  'TargetFile',
] as const;

/** The input of a call as an object. Text cut to the display limit no longer parses, but the path
 *  of a file stands at its beginning. */
function fileOf(input: string | null): string | null {
  if (input === null) return null;
  for (const key of PATH_KEYS) {
    const found = new RegExp(`^\\s*"${key}":\\s*("(?:[^"\\\\]|\\\\.)*")`, 'm').exec(
      input.replace(/^\s*\{/, '{\n'),
    )?.[1];
    if (found === undefined) continue;
    try {
      const path: unknown = JSON.parse(found);
      if (typeof path === 'string' && path !== '') return path;
    } catch {
      // not a path this reader understands
    }
  }
  return null;
}

/** `request` is the one-line text of the call: for a file tool, its path. */
export function stepOf(
  tool: string,
  input: string | null,
  request: string | null = null,
): Step {
  const kind = stepKind(tool);
  if (kind === 'server') {
    const server = tool.split('__')[1];
    return { kind, subject: server === undefined || server === '' ? null : server };
  }
  if (kind !== 'edit' && kind !== 'read') return { kind, subject: null };
  const line = request?.split('\n')[0]?.trim() ?? '';
  return {
    kind,
    subject: fileOf(input) ?? (/^(?:\/|~\/|[A-Za-z]:\\)\S*$/.test(line) ? line : null),
  };
}

/** Lines added and removed as the tool itself counted them: `… in a.ts (+2/-1 lines).` */
export function countedDiff(
  resultText: string,
): { added: number; removed: number } | null {
  const [, added, removed] = /\(\+(\d+)\/-(\d+) lines?\)\.?\s*$/.exec(resultText) ?? [];
  return added === undefined || removed === undefined
    ? null
    : { added: Number(added), removed: Number(removed) };
}

/**
 * What an edit that ended well changed, when its runtime keeps no diff: the file it was asked for,
 * and the lines its `outcome` counts (`+3 −1`), or its `output` where the tool counts them itself.
 */
export function namedChange(
  step: Step,
  outcome: string | null,
  output: string | null = null,
): ChangedFile[] {
  if (step.kind !== 'edit' || step.subject === null) return [];
  const path = step.subject;
  const written = /^wrote (\d+) lines?$/.exec(outcome ?? '')?.[1];
  if (written !== undefined && /^Created file\.\s*$/m.test(output ?? ''))
    return [{ path, change: 'created', added: Number(written), removed: 0 }];
  const [, added, removed] = /^\+(\d+) −(\d+)$/.exec(outcome ?? '') ?? [];
  const counted =
    added === undefined || removed === undefined
      ? countedDiff(output ?? '')
      : { added: Number(added), removed: Number(removed) };
  return [
    {
      path,
      change: 'edited',
      added: counted?.added ?? null,
      removed: counted?.removed ?? null,
    },
  ];
}
