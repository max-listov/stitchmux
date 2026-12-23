import type { AgentProvider } from '../index.ts';
import {
  buildCodexArgv,
  codexLaunchEnv,
  codexLaunchEnvKeys,
  launchInputs,
  preflight,
} from './launch.ts';
import { inspectChatPane, scanPane } from './pane.ts';
import { historyFile } from './resume.ts';
import { codexLastModel, codexUsedTokens, parseCodexTranscript } from './transcript.ts';
import { codexTurns } from './turns.ts';

/** Codex provider — fresh identity is promoted by the pending bootstrap transaction. */
export const codexProvider: AgentProvider = {
  id: 'codex',
  preflight,
  buildArgv: buildCodexArgv,
  launchEnv: codexLaunchEnv,
  launchEnvKeys: codexLaunchEnvKeys,
  launchInputs,
  historyFile,
  parse: parseCodexTranscript,
  turns: codexTurns,
  usedTokens: codexUsedTokens,
  lastModel: codexLastModel,
  scanPane,
  inspectChatPane,
  chatPickup: 'transcript',
};
