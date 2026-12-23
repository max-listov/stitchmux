import pkg from '../package.json' with { type: 'json' };

export {
  type CodexRuntimeCursor,
  CodexRuntimeCursorSchema,
  codexRuntimeUpdates,
} from './agent/codex/owned/cursor.ts';
export {
  type OwnedCodexReadOptions,
  readCodexRuntime,
} from './agent/codex/owned/read.ts';
export {
  type OwnedCodexRead,
  OwnedCodexReadSchema,
  type OwnedCodexSnapshot,
  OwnedCodexSnapshotSchema,
} from './agent/codex/owned/schema.ts';
export { NATIVE_RUNTIME_TTL_MS } from './runtime/projectionSchema.ts';
export const CODEX_RUNTIME_READER_VERSION: string = pkg.version;
