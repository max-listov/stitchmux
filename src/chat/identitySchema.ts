import { z } from 'zod';

/** Session selectors exclude whitespace and delimiters used by exact routing. */
export const SESSION_NAME_RE = /^[^|\s#:]+$/;
/** Machine identity is an extensible lowercase slug, not a fixed fleet enum. */
export const RC_PREFIX_RE = /^[a-z][a-z0-9-]*$/;
/** Scoped local application identifier and session ownership namespace. */
export const AppIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'App id must be lowercase alphanumeric with . _ -');
export const AppNamespaceSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'App namespace must be lowercase alphanumeric with . _ -');
/** Execution runtime is independent of the selected model provider. */
export const AgentKindSchema = z.enum(['claude', 'codex', 'opencode', 'custom', 'antigravity']);

const managedPeerFields = {
  kind: z.literal('managed'),
  source: z.literal('stitchmux'),
  machine: z.string().regex(RC_PREFIX_RE),
  agent: AgentKindSchema,
  session: z.string().min(1).regex(SESSION_NAME_RE),
  threadId: z.uuid(),
};
const cliPrincipalFields = {
  kind: z.literal('cli'),
  source: z.literal('stitchmux'),
  machine: z.string().regex(RC_PREFIX_RE),
};
const servicePrincipalFields = {
  kind: z.literal('service'),
  source: z.literal('stitchmux'),
  machine: z.string().regex(RC_PREFIX_RE),
  transport: z.enum(['local', 'declared-service']),
};
const appGrantPrincipalFields = {
  kind: z.literal('app-grant'),
  source: z.literal('stitchmux'),
  machine: z.string().regex(RC_PREFIX_RE),
  grantId: z.uuid(),
  appId: AppIdSchema,
  appNamespace: AppNamespaceSchema,
};
const codexAppPeerFields = {
  kind: z.literal('codex-app'),
  source: z.literal('codex-app'),
  machine: z.string().regex(RC_PREFIX_RE),
  agent: z.literal('codex'),
  threadId: z.uuid(),
  name: z.string().min(1).max(240).nullable(),
};
const ownerTargetFields = { kind: z.literal('owner') };
const externalTargetFields = {
  kind: z.literal('external'),
  source: z.literal('stitchmux'),
  name: z.string().min(1).regex(SESSION_NAME_RE),
};

export const ManagedPeerSchema = z.object(managedPeerFields).strict();
export const CliPrincipalSchema = z.object(cliPrincipalFields).strict();
export const ServicePrincipalSchema = z.object(servicePrincipalFields).strict();
export const AppGrantPrincipalSchema = z.object(appGrantPrincipalFields).strict();
export const CodexAppPeerSchema = z.object(codexAppPeerFields).strict();
/** Sender identifies ingress; it does not authenticate an attributed human. */
export const ChatPrincipalSchema = z.union([
  ManagedPeerSchema,
  CodexAppPeerSchema,
  CliPrincipalSchema,
  ServicePrincipalSchema,
  AppGrantPrincipalSchema,
]);
/** Out-of-band destinations never masquerade as managed sessions. */
export const OwnerTargetSchema = z.object(ownerTargetFields).strict();
export const ExternalTargetSchema = z.object(externalTargetFields).strict();
export const ChatTargetSchema = z.union([
  ManagedPeerSchema,
  CodexAppPeerSchema,
  OwnerTargetSchema,
  ExternalTargetSchema,
]);

/** Forward-tolerant wire-output identity schemas (strip unknown additive daemon keys). */
export const ManagedPeerOutputSchema = z.object(managedPeerFields);
export const CliPrincipalOutputSchema = z.object(cliPrincipalFields);
export const ServicePrincipalOutputSchema = z.object(servicePrincipalFields);
export const AppGrantPrincipalOutputSchema = z.object(appGrantPrincipalFields);
export const CodexAppPeerOutputSchema = z.object(codexAppPeerFields);
export const ChatPrincipalOutputSchema = z.union([
  ManagedPeerOutputSchema,
  CodexAppPeerOutputSchema,
  CliPrincipalOutputSchema,
  ServicePrincipalOutputSchema,
  AppGrantPrincipalOutputSchema,
]);
export const OwnerTargetOutputSchema = z.object(ownerTargetFields);
export const ExternalTargetOutputSchema = z.object(externalTargetFields);
export const ChatTargetOutputSchema = z.union([
  ManagedPeerOutputSchema,
  CodexAppPeerOutputSchema,
  OwnerTargetOutputSchema,
  ExternalTargetOutputSchema,
]);

export type ChatPrincipal = z.infer<typeof ChatPrincipalSchema>;
export type ChatTarget = z.infer<typeof ChatTargetSchema>;
