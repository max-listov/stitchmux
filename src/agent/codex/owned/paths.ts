import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { hasNativeRuntime } from '../../../runtime/modes.ts';
import type { MachineConfig, Session } from '../../../types.ts';

export function isOwnedCodex(s: Pick<Session, 'agent' | 'runtime'>): boolean {
  return s.agent === 'codex' && hasNativeRuntime(s);
}

const key = (m: Pick<MachineConfig, 'stateDir'>, name: string): string =>
  createHash('sha256')
    .update(JSON.stringify([m.stateDir, name]))
    .digest('hex')
    .slice(0, 24);

/**
 * Per-session short Unix socket directory under `/tmp` (keeps paths < 100 bytes on macOS while
 * isolating each sandboxed Codex App Server so sibling sessions cannot access each other's socket).
 */
export function ownedCodexSocket(
  m: Pick<MachineConfig, 'stateDir'>,
  name: string,
): string {
  return join(
    '/tmp',
    `stitchmux-codex-${process.getuid?.() ?? 0}`,
    key(m, name),
    'app.sock',
  );
}

export function ownedCodexStatusPath(
  m: Pick<MachineConfig, 'stateDir'>,
  name: string,
): string {
  return join(m.stateDir, 'codex-runtime', `${key(m, name)}.json`);
}
