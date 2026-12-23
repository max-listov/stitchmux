import type { AgentProvider } from '../index.ts';
import { detectFork } from './fork.ts';
import {
  buildClaudeArgv,
  claudeLaunchEnv,
  claudeLaunchEnvKeys,
  launchInputs,
  preflight,
} from './launch.ts';
import { settleMenu } from './menuStep.ts';
import { inspectChatPane, scanPane, sendQueued } from './pane.ts';
import { reportedTurn } from './reportedTurn.ts';
import { findHistoryElsewhere, historyFile } from './resume.ts';
import {
  claudeLastModel,
  claudeUsedTokens,
  parseClaudeTranscript,
} from './transcript.ts';
import { claudeTurns } from './turns.ts';

/** Claude Code provider — everything agent-specific for `agent: "claude"`. */
export const claudeProvider: AgentProvider = {
  id: 'claude',
  preflight,
  buildArgv: buildClaudeArgv,
  launchEnv: claudeLaunchEnv,
  launchEnvKeys: claudeLaunchEnvKeys,
  launchInputs,
  historyFile,
  findHistoryElsewhere,
  detectFork,
  parse: parseClaudeTranscript,
  turns: claudeTurns,
  usedTokens: claudeUsedTokens,
  lastModel: claudeLastModel,
  scanPane,
  reportedTurn,
  settleMenu,
  inspectChatPane,
  sendQueued,
};
