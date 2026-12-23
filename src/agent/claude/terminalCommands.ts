import { z } from 'zod';
import { refusals } from '../../control/schema/refusals.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { fileStamp } from '../../util/fileStamp.ts';
import { run } from '../../util/spawn.ts';
import { claudeLaunchEnv } from './launch.ts';
import type { ControlCommand } from './native/commandSchema.ts';
import { claudeCommands } from './native/commands.ts';

/*
 * The slash commands of a Claude session that runs in a terminal. Its own process answers nobody but
 * the person at the keyboard, so another one is asked: started in the same folder on the same
 * profile, it says what it offers before the first message and ends. No model is called.
 */

const ASK = `${JSON.stringify({
  type: 'control_request',
  request_id: 'commands',
  request: { subtype: 'initialize' },
})}\n`;
const AnswerSchema = z.object({
  type: z.literal('control_response'),
  response: z.object({
    response: z.object({
      commands: z.array(
        z.object({
          name: z.string().min(1),
          description: z.string().default(''),
          argumentHint: z.string().default(''),
          aliases: z.array(z.string()).default([]),
        }),
      ),
    }),
  }),
});

const TIMEOUT_MS = 20_000;
/** A skill added meanwhile appears after this; the program itself is asked again when it changes. */
const FRESH_MS = 5 * 60_000;
const REMEMBERED = 64;
const known = new Map<string, { at: number; commands: Promise<ControlCommand[]> }>();

export function terminalClaudeCommands(
  m: MachineConfig,
  session: Session,
  now = Date.now(),
): Promise<ControlCommand[]> {
  if (!m.claudeBin)
    throw refusals.errors.UNAVAILABLE({
      message: 'The claude program is not configured',
    });
  const env = claudeLaunchEnv(m, session);
  const key = JSON.stringify([
    m.claudeBin,
    fileStamp(m.claudeBin),
    session.dir,
    env.CLAUDE_CONFIG_DIR ?? null,
  ]);
  const last = known.get(key);
  if (last !== undefined && now - last.at < FRESH_MS) return last.commands;
  const commands = ask(m.claudeBin, session.dir, env);
  known.delete(key);
  known.set(key, { at: now, commands });
  const oldest = known.size > REMEMBERED ? known.keys().next().value : undefined;
  if (oldest !== undefined) known.delete(oldest);
  // A failure is not an answer to remember.
  commands.catch(() => {
    if (known.get(key)?.commands === commands) known.delete(key);
  });
  return commands;
}

async function ask(
  bin: string,
  cwd: string,
  env: Record<string, string>,
): Promise<ControlCommand[]> {
  const result = await run(
    [
      bin,
      '-p',
      ...['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      '--no-session-persistence',
      // Neither its servers nor its hooks: they are the session's, and this is not the session.
      ...['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'],
      ...['--settings', '{"disableAllHooks":true}'],
    ],
    { cwd, env, input: ASK, timeoutMs: TIMEOUT_MS },
  );
  for (const line of result.stdout.split('\n')) {
    if (!line.includes('"control_response"')) continue;
    const answer = AnswerSchema.safeParse(JSON.parse(line));
    if (!answer.success) continue;
    const { commands } = answer.data.response.response;
    // Two underscores mark what the program keeps for itself.
    return claudeCommands(commands.filter((command) => !command.name.startsWith('__')));
  }
  throw refusals.errors.UNAVAILABLE({
    message: result.timedOut
      ? 'Claude Code did not say in time which commands it has'
      : 'Claude Code did not say which commands it has',
  });
}
