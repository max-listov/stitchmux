import { z } from 'zod';

/** Built-in local terminal client application identity and channel for `stitchmux attach`. */
export const TERMINAL_CLIENT_APPLICATION_ID = 'stitchmux-terminal';
export const TERMINAL_CLIENT_CHANNEL_ID = 'attach';

export const OriginTokenSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
const GRANT_ORIGIN_REVISION_RE =
  /^grant-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const grantOriginRevision = (grantId: string): string => `grant-${grantId}`;
export const AttributedActorSchema = z.enum(['human', 'agent', 'application']);
export type AttributedActor = z.infer<typeof AttributedActorSchema>;
const grantMessageOriginInputFields = {
  channels: z.array(OriginTokenSchema).min(1).max(64),
  actors: z.array(AttributedActorSchema).min(1).max(3).default(['human']),
};
export const GrantMessageOriginInputSchema = z
  .object(grantMessageOriginInputFields)
  .strict();
export const GrantMessageOriginInputOutputSchema = z.object(
  grantMessageOriginInputFields,
);
export type GrantMessageOriginInput = z.input<typeof GrantMessageOriginInputSchema>;
export type GrantMessageOriginNormalized = z.output<typeof GrantMessageOriginInputSchema>;

const grantMessageOriginFields = {
  revision: z.string().regex(GRANT_ORIGIN_REVISION_RE),
  channels: z.array(OriginTokenSchema).min(1).max(64),
  actors: z.array(AttributedActorSchema).min(1).max(3),
  ownerNotifications: z.literal(false),
};
/** Strict disk-storage variant for `grants.json`. */
export const GrantMessageOriginRecordSchema = z.object(grantMessageOriginFields).strict();
/** Forward-tolerant wire-output variant for `AppGrantPublic`. */
export const GrantMessageOriginSchema = z.object(grantMessageOriginFields);
export type GrantMessageOrigin = z.infer<typeof GrantMessageOriginSchema>;
export const MessageAttributionSchema = z
  .object({
    applicationId: OriginTokenSchema,
    channelId: OriginTokenSchema,
    actor: AttributedActorSchema,
  })
  .strict();
export const MessageApplicationsSchema = z
  .record(
    OriginTokenSchema,
    z
      .object({
        revision: OriginTokenSchema,
        callers: z.array(OriginTokenSchema).min(1).max(64),
        channels: z.array(OriginTokenSchema).min(1).max(64),
        actors: z.array(AttributedActorSchema).min(1).max(3),
        ownerNotifications: z.boolean().default(false),
        rawHumanPrompt: z.boolean().optional(),
      })
      .strict(),
  )
  .default({});
export const MessageOriginSchema = z.object({
  ingress: z.enum(['cli', 'local-control', 'service', 'managed', 'codex-app', 'unknown']),
  actor: z.enum(['human', 'agent', 'application', 'unknown']),
  assurance: z.enum(['runtime-identity', 'application-attested', 'unknown']),
  application: z
    .object({
      ...MessageAttributionSchema.shape,
      revision: OriginTokenSchema,
      digest: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .nullable(),
});
export const NotificationAudienceSchema = z.enum(['conversation', 'owner']);
export type MessageOrigin = z.infer<typeof MessageOriginSchema>;
export type MessageAttribution = z.infer<typeof MessageAttributionSchema>;
export type NotificationAudience = z.infer<typeof NotificationAudienceSchema>;

/** Missing historical evidence is not permission to infer an author or notify a human. */
export function unknownMessageOrigin(): MessageOrigin {
  return {
    ingress: 'unknown',
    actor: 'unknown',
    assurance: 'unknown',
    application: null,
  };
}
