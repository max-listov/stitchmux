import { z } from 'zod';
import { ATTACHMENT_LIMITS } from '../attachments/reference.ts';
import { AgentKindSchema } from '../chat/identitySchema.ts';
import type { Session } from '../types.ts';
import { hasNativeRuntime } from './modes.ts';

export const RuntimeCapabilitiesSchema = z.object({
  runtime: AgentKindSchema,
  structured: z.boolean(),
  creation: z.object({
    noInference: z.boolean(),
    inference: z.enum(['required', 'not-guaranteed', 'deferred']),
    requirements: z
      .array(z.enum(['delegation', 'explicit-model']))
      .max(2)
      .optional(),
    reason: z.enum([
      'native-rollout-requires-bootstrap',
      'provider-initialization-not-certified',
      'delegated-input-only',
    ]),
  }),
  delegation: z.boolean().optional(),
  sleep: z.boolean().optional(),
  modelCatalog: z.boolean(),
  /** The model of a session in a terminal can be read with `model.list` and changed with `terminal.model`. */
  terminalModel: z.boolean().optional(),
  /** The turn of a session in a terminal can be stopped with `terminal.interrupt`. */
  terminalInterrupt: z.boolean().optional(),
  modelSelection: z.boolean(),
  approval: z.boolean(),
  input: z.boolean(),
  nativeStream: z.boolean(),
  interrupt: z.boolean(),
  resume: z.boolean(),
  imageInput: z.boolean(),
  /**
   * The largest single image, in bytes, this runtime's provider path takes. Admission refuses a
   * larger one — `attachment.begin` for this target and `message.send` — so nothing is accepted
   * that the turn would then drop. Optional on the wire schema so N-1 daemons that predate this
   * field remain readable by newer clients.
   */
  imageMaxBytes: z.number().int().positive().optional(),
  selectionDefaults: z.boolean(),
  turnOptions: z.boolean(),
  turnSteering: z.boolean(),
  history: z.boolean(),
  /** Whether the session can export a bounded portable handoff summary for another runtime. */
  handoffExport: z.boolean().optional(),
  fork: z.boolean(),
  /** Whether `session.fork` can target a different workspace directory than the source session. */
  forkWorkspace: z.boolean().optional(),
  compaction: z.boolean(),
  rollback: z.boolean(),
  applicationPolicy: z.boolean(),
  /** The runtime names its own slash commands, and one can be run as a turn. */
  commandCatalog: z.boolean(),
  /** The permission mode a turn runs under can be read and changed while the session lives. */
  permissionModes: z.boolean(),
  /** The runtime can record the files a turn modifies and put them back on request. */
  fileCheckpoints: z.boolean(),
  /** The session's MCP servers can be read, and one can be enabled, disabled or reconnected. */
  mcpControl: z.boolean(),
  /**
   * Subagent observation and direct-input capability for runtimes that own child conversations.
   * Absent on runtimes that do not publish child subagent summaries.
   */
  subagents: z
    .object({
      observe: z.boolean(),
      transcript: z.boolean(),
      directInput: z.boolean(),
    })
    .optional(),
});
export type RuntimeCapabilities = z.infer<typeof RuntimeCapabilitiesSchema>;
export type DeclaredRuntimeCapabilities = RuntimeCapabilities & {
  readonly imageMaxBytes: number;
};
export const RuntimeCatalogInputSchema = z.object({}).strict();
export const RuntimeCatalogSchema = z.object({
  runtimes: z
    .array(
      z.object({
        // The agent family. It is not a unique key: an agent with more than one execution mode
        // contributes one row per mode, and `mode` is what separates them.
        runtime: AgentKindSchema,
        /** The execution mode this row describes, because availability differs per mode. */
        mode: z.enum(['tui', 'app-server', 'native']),
        availability: z.enum(['configured', 'unavailable']),
        reason: z.string().nullable(),
        capabilities: RuntimeCapabilitiesSchema,
      }),
    )
    .max(8),
});

/**
 * The largest single image each runtime's provider path takes: one number, read by admission and
 * handed to the driver, so the two cannot disagree.
 *
 * The attachment store holds up to `ATTACHMENT_LIMITS.imageBytes`. Claude and Antigravity send an
 * image inline through a StitchKit driver whose bound is 5 MiB; for Antigravity it is also what fits
 * the ACP line a replayed image travels in (8 MiB), and for Claude it is under the API's 10 MB of
 * base64 per image. Codex and OpenCode read the file themselves and were accepted live just under
 * the store's limit; a custom runtime has no narrower path.
 */
export const RUNTIME_IMAGE_BYTES = {
  claude: 5 * 1024 * 1024,
  antigravity: 5 * 1024 * 1024,
  codex: ATTACHMENT_LIMITS.imageBytes,
  opencode: ATTACHMENT_LIMITS.imageBytes,
  custom: ATTACHMENT_LIMITS.imageBytes,
} as const satisfies Record<Session['agent'], number>;

const uncertifiedCreation = {
  noInference: false,
  inference: 'not-guaranteed',
  reason: 'provider-initialization-not-certified',
} as const;
const unsupportedNativeOperations = {
  creation: uncertifiedCreation,
  commandCatalog: false,
  permissionModes: false,
  fileCheckpoints: false,
  mcpControl: false,
  imageInput: false,
  selectionDefaults: false,
  turnOptions: false,
  turnSteering: false,
  history: false,
  handoffExport: false,
  fork: false,
  forkWorkspace: false,
  compaction: false,
  rollback: false,
  applicationPolicy: false,
};
const nativeOperations = {
  ...unsupportedNativeOperations,
  imageInput: true,
  selectionDefaults: true,
  turnOptions: true,
  history: true,
  handoffExport: true,
  fork: true,
  compaction: true,
  applicationPolicy: true,
};
const capabilities = {
  /**
   * Declared for the NATIVE mode; the degrade mask below produces the interactive row from it.
   *
   * Reading this record directly would misdescribe an interactive session, which is the common case
   * — only `runtimeCapabilities()` is honest, because it applies the mask when the session has no
   * native runtime. Rollback stays off: the runtime will not un-say a conversation, and a capability
   * advertised without an implementation behind it is a promise the control plane breaks on the
   * first call.
   */
  claude: {
    runtime: 'claude',
    imageMaxBytes: RUNTIME_IMAGE_BYTES.claude,
    structured: true,
    modelCatalog: true,
    modelSelection: true,
    approval: true,
    input: true,
    nativeStream: true,
    interrupt: true,
    resume: true,
    ...unsupportedNativeOperations,
    creation: {
      noInference: true,
      inference: 'deferred',
      reason: 'delegated-input-only',
      requirements: ['delegation', 'explicit-model'],
    },
    selectionDefaults: true,
    turnOptions: true,
    turnSteering: true,
    imageInput: true,
    commandCatalog: true,
    permissionModes: true,
    fileCheckpoints: true,
    mcpControl: true,
    history: true,
    handoffExport: true,
    fork: true,
    compaction: true,
  },
  codex: {
    runtime: 'codex',
    imageMaxBytes: RUNTIME_IMAGE_BYTES.codex,
    structured: true,
    modelCatalog: true,
    modelSelection: true,
    approval: true,
    input: true,
    nativeStream: true,
    interrupt: true,
    resume: true,
    ...nativeOperations,
    forkWorkspace: true,
    turnSteering: true,
    creation: {
      noInference: true,
      inference: 'deferred',
      reason: 'native-rollout-requires-bootstrap',
    },
  },
  opencode: {
    runtime: 'opencode',
    imageMaxBytes: RUNTIME_IMAGE_BYTES.opencode,
    structured: true,
    modelCatalog: true,
    modelSelection: true,
    approval: true,
    input: true,
    nativeStream: true,
    interrupt: true,
    resume: true,
    ...nativeOperations,
  },
  custom: {
    runtime: 'custom',
    imageMaxBytes: RUNTIME_IMAGE_BYTES.custom,
    structured: true,
    modelCatalog: true,
    modelSelection: true,
    approval: true,
    input: false,
    nativeStream: true,
    interrupt: true,
    resume: true,
    ...unsupportedNativeOperations,
    selectionDefaults: true,
    turnOptions: true,
    history: true,
    handoffExport: true,
    imageInput: true,
  },
  antigravity: {
    runtime: 'antigravity',
    imageMaxBytes: RUNTIME_IMAGE_BYTES.antigravity,
    structured: true,
    modelCatalog: true,
    modelSelection: true,
    approval: true,
    input: false,
    nativeStream: true,
    interrupt: true,
    resume: true,
    ...unsupportedNativeOperations,
    selectionDefaults: true,
    turnOptions: true,
    turnSteering: true,
    imageInput: true,
    commandCatalog: true,
    permissionModes: true,
    history: true,
    handoffExport: true,
    compaction: true,
    subagents: {
      observe: true,
      transcript: true,
      directInput: false,
    },
  },
} satisfies Record<Session['agent'], DeclaredRuntimeCapabilities>;

const antigravityDelegatedCreation: RuntimeCapabilities['creation'] = {
  noInference: true,
  inference: 'deferred',
  reason: 'delegated-input-only',
  requirements: ['delegation', 'explicit-model'],
};

export interface RuntimeCapabilityOptions {
  /** Whether the host OS process sandbox (`bwrap` / Seatbelt) is verified available. */
  readonly processSandboxAvailable?: boolean | undefined;
}

export function runtimeCapabilities(
  session: Pick<Session, 'agent' | 'runtime'> &
    Partial<Pick<Session, 'delegation' | 'sandbox'>>,
  options: RuntimeCapabilityOptions = {},
): DeclaredRuntimeCapabilities {
  const declared: DeclaredRuntimeCapabilities = capabilities[session.agent];
  if (!hasNativeRuntime(session)) {
    const { subagents: _subagents, ...base } = declared;
    return {
      ...base,
      structured: false,
      modelCatalog: false,
      modelSelection: false,
      approval: false,
      input: false,
      nativeStream: false,
      interrupt: false,
      ...unsupportedNativeOperations,
      ...(session.agent === 'claude'
        ? { terminalModel: true, terminalInterrupt: true }
        : {}),
      sleep: ['codex', 'claude'].includes(session.agent),
    };
  }
  const antigravityDelegationReady =
    session.agent === 'antigravity' &&
    (options.processSandboxAvailable ?? session.delegation !== undefined);
  const delegationSupported =
    ['codex', 'claude'].includes(session.agent) || antigravityDelegationReady;
  const delegatedAntigravity =
    session.agent === 'antigravity' && session.delegation !== undefined;
  const sandboxedOpenCode = session.agent === 'opencode' && session.sandbox !== undefined;
  return {
    ...declared,
    ...(antigravityDelegationReady ? { creation: antigravityDelegatedCreation } : {}),
    delegation: delegationSupported,
    ...(sandboxedOpenCode ? { fork: false, forkWorkspace: false } : {}),
    ...(session.delegation?.applicationAuthority === undefined
      ? {}
      : { turnSteering: false, approval: false, input: false }),
    ...(delegatedAntigravity
      ? {
          turnSteering: false,
          approval: false,
          input: false,
          permissionModes: false,
          commandCatalog: false,
          compaction: false,
        }
      : {}),
    sleep: ['codex', 'claude', 'antigravity'].includes(session.agent),
  };
}
