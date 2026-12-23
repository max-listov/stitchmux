import { z } from 'zod';

/**
 * The OpenCode 2.x HTTP API (`opencode serve`, `/api/...`), read only as far as the managed driver
 * needs it. Response objects strip unknown fields: the server adds fields between releases, and a
 * new field must not stop a running session. Required fields stay required, so a renamed one fails.
 */
const Id = z.string().min(1).max(256);

export const V2ModelRefSchema = z.object({
  id: Id,
  providerID: Id,
  variant: z.string().max(128).optional(),
});
export type V2ModelRef = z.infer<typeof V2ModelRefSchema>;

export const V2TokensSchema = z.object({
  input: z.number(),
  output: z.number(),
  reasoning: z.number(),
  cache: z.object({ read: z.number(), write: z.number() }),
});

export const V2ErrorSchema = z.object({
  type: z.string().max(256),
  message: z.string(),
  status: z.number().int().optional(),
  retryAfterMs: z.number().nonnegative().optional(),
});
export type V2Error = z.infer<typeof V2ErrorSchema>;

export const V2SessionSchema = z.object({
  id: Id.regex(/^ses/),
  agent: z.string().max(128).optional(),
  model: V2ModelRefSchema.optional(),
  title: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  location: z.object({ directory: z.string() }),
});
export type V2Session = z.infer<typeof V2SessionSchema>;

export const V2InfoSchema = z.object({ version: z.string().min(1).max(64) });

export const V2ModelSchema = z.object({
  id: Id,
  providerID: Id,
  name: z.string(),
  status: z.string().optional(),
  enabled: z.boolean().optional(),
  capabilities: z
    .object({ input: z.array(z.string().max(64)).max(32).optional() })
    .optional(),
  variants: z
    .array(z.object({ id: z.string().min(1).max(128) }))
    .max(64)
    .optional(),
});

export const V2AgentSchema = z.object({
  id: z.string().min(1).max(128),
  mode: z.enum(['subagent', 'primary', 'all']),
  hidden: z.boolean().nullish(),
  prompt: z.string().optional(),
  permissions: z
    .array(
      z.object({
        action: z.string().max(256),
        resource: z.string().max(4096),
        effect: z.enum(['allow', 'ask', 'deny']),
      }),
    )
    .max(4096)
    .optional(),
});

export const V2PermissionSchema = z.object({
  id: Id,
  sessionID: Id,
  action: z.string().max(256),
  resources: z.array(z.string()).max(256),
  save: z.array(z.string()).max(256).optional(),
  source: z.object({ type: z.literal('tool'), messageID: Id, id: Id }).optional(),
});
export type V2Permission = z.infer<typeof V2PermissionSchema>;

const V2FormOptionSchema = z.object({
  value: z.string(),
  label: z.string().max(256),
  description: z.string().max(1_024).optional(),
});
export const V2FormFieldSchema = z.object({
  key: z.string().min(1).max(256),
  type: z.string().max(64),
  title: z.string().max(256).optional(),
  description: z.string().max(2_048).optional(),
  hidden: z.boolean().optional(),
  custom: z.boolean().optional(),
  options: z.array(V2FormOptionSchema).max(32).optional(),
});
export type V2FormField = z.infer<typeof V2FormFieldSchema>;
export const V2FormSchema = z.object({
  id: Id,
  sessionID: Id,
  title: z.string().max(2_048),
  fields: z.array(V2FormFieldSchema).min(1).max(64),
});
export type V2Form = z.infer<typeof V2FormSchema>;

const ToolContentSchema = z.object({ type: z.string(), text: z.string().optional() });
const ToolMetadataSchema = z
  .object({
    exit: z.number().int().nullable().optional(),
    interrupted: z.boolean().optional(),
    timeout: z.boolean().optional(),
    title: z.string().optional(),
  })
  .optional();
export const V2ToolStateSchema = z.object({
  status: z.enum(['streaming', 'running', 'completed', 'error']),
  input: z.record(z.string(), z.unknown()).optional(),
  content: z.array(ToolContentSchema).max(256).optional(),
  metadata: ToolMetadataSchema,
  error: V2ErrorSchema.optional(),
});

const AssistantContentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('reasoning'), text: z.string() }),
  z.object({
    type: z.literal('tool'),
    id: Id,
    name: z.string().max(128),
    state: V2ToolStateSchema,
    time: z.object({ created: z.number(), completed: z.number().optional() }).optional(),
  }),
]);

/** A user message's file. OpenCode 2.4 answers an inline image with its bytes in `data` and no
 * `uri`; only `name` identifies the attachment here, and the bytes are elided before parsing. */
const FileAttachmentSchema = z.object({
  uri: z.string().optional(),
  name: z.string().optional(),
});

export const V2UserMessageSchema = z.object({
  type: z.literal('user'),
  id: Id,
  time: z.object({ created: z.number() }),
  text: z.string(),
  files: z.array(FileAttachmentSchema).max(64).optional(),
});
export const V2AssistantMessageSchema = z.object({
  type: z.literal('assistant'),
  id: Id,
  time: z.object({ created: z.number(), completed: z.number().optional() }),
  agent: z.string().max(128).optional(),
  model: V2ModelRefSchema,
  content: z.array(AssistantContentSchema).max(512),
  finish: z.string().max(64).optional(),
  tokens: V2TokensSchema.optional(),
  error: V2ErrorSchema.optional(),
});
export const V2IdleMessageSchema = z.object({
  type: z.literal('idle'),
  id: Id,
  time: z.object({ created: z.number() }),
  outcome: z.enum(['succeeded', 'failed', 'interrupted']),
  error: V2ErrorSchema.optional(),
});
export const V2CompactionMessageSchema = z.object({
  type: z.literal('compaction'),
  id: Id,
  time: z.object({ created: z.number() }),
  status: z.string().max(64),
  summary: z.string().optional(),
});
const V2OtherMessageSchema = z.object({
  type: z.string().max(64),
  id: Id,
  time: z.object({ created: z.number() }),
});

export type V2Message =
  | z.infer<typeof V2UserMessageSchema>
  | z.infer<typeof V2AssistantMessageSchema>
  | z.infer<typeof V2IdleMessageSchema>
  | z.infer<typeof V2CompactionMessageSchema>
  | { type: 'other'; id: string; time: { created: number } };

/**
 * One durable message entry, dispatched on its declared kind: a known kind is read by its own
 * schema and fails on drift, never falling through to a looser shape. Kinds the driver does not
 * read (model/agent switches, synthetic, shell, skill, system) are `other`.
 */
export function parseV2Message(raw: unknown): V2Message {
  const head = V2OtherMessageSchema.parse(raw);
  switch (head.type) {
    case 'user':
      return V2UserMessageSchema.parse(raw);
    case 'assistant':
      return V2AssistantMessageSchema.parse(raw);
    case 'idle':
      return V2IdleMessageSchema.parse(raw);
    case 'compaction':
      return V2CompactionMessageSchema.parse(raw);
    default:
      return { type: 'other', id: head.id, time: head.time };
  }
}

export const V2MessagePageSchema = z.object({
  data: z.array(z.unknown()).max(256),
  cursor: z
    .object({
      next: z.string().max(4_096).nullish(),
      previous: z.string().max(4_096).nullish(),
    })
    .optional(),
});

export const V2EventSchema = z.object({
  id: z.string().max(256).optional(),
  created: z.number().optional(),
  type: z.string().min(1).max(256),
  data: z.unknown(),
});
export type V2Event = z.infer<typeof V2EventSchema>;
