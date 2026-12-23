import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { refusals } from '../control/schema/refusals.ts';
import {
  type CommunicationAuthorization,
  type CommunicationAuthorizationInput,
  CommunicationAuthorizationInputSchema,
  CommunicationAuthorizationSchema,
} from './communicationAuthorizationSchema.ts';
import {
  type CorrespondenceRegistrations,
  type LocalMessageLookup,
  resolveCommunicationBasis,
} from './communicationBasis.ts';
import type { ChatPrincipal, ChatTarget } from './identitySchema.ts';
import type { MessageOrigin } from './originSchema.ts';

/** The refusal names what would be accepted. A gate that says only "denied" tells the reader to
 *  guess, and guessing at an authorization is the failure this whole object exists to prevent. */
const COMMUNICATION_BASES = [
  'user-instruction    — the user said it in YOUR conversation; quote it and say where',
  'peer-letter         — a peer letter carried the user’s words; quote them and reference it as <peer thread uuid>#<message uuid>; good for its author and for anyone the work it hands on needs',
  'thread-continuation — the two of you have already written about this --task; stitchmux finds that letter itself, so nothing is supplied',
];

export const COMMUNICATION_AUTHORIZATION_HELP = `--communication-authorization <JSON file> is required for the FIRST letter to a session about a --task. A reply to its letter, and every further letter with the same --task, needs no file. Legal bases:
  ${COMMUNICATION_BASES.join('\n  ')}
Opening file:
${JSON.stringify(
  {
    basis: 'user-instruction',
    whyThisCommunicationIsNecessaryAndWithinTheUserAuthorizedScope:
      '<40–4000 characters: why this peer and this authorized work>',
    userAuthorizationQuote: '<verbatim user words>',
    sourceMessageRef: '<your address> · user message <date time>',
  },
  null,
  2,
)}
For user-instruction the reference is prose for the reader and is not checked: it says where and when the person said it, e.g. "host-a:agent-a · user message 2026-09-15 13:31 +07:00". Do not search a transcript for a message id.
One user-instruction file serves every recipient the user's words cover.
For peer-letter use the same rationale, a verbatim quote from that letter and sourceMessageRef "<peer thread uuid>#<message uuid>".
A program that sends through the control service names the continuation itself:
${JSON.stringify({ basis: 'thread-continuation', sourceMessageRef: '<peer thread uuid>#<your accepted message uuid>' }, null, 2)}
That reference is printed by the send that created the letter ("letter <peer thread uuid>#<message uuid>") and listed again by 'stitchmux msg sent [task] [--json]'; copy it whole rather than composing it.
These are unverified consent claims, not credentials or permission to transfer files.`;

export function requireCommunicationAuthorization(
  from: ChatPrincipal,
  origin: MessageOrigin,
  evidence: CommunicationAuthorization | null | undefined,
): void {
  if (evidence != null) {
    CommunicationAuthorizationSchema.parse(evidence);
    if (evidence.basis === undefined)
      throw refusals.errors.COMMUNICATION_AUTHORIZATION_UNVERIFIED({
        message: `communicationAuthorization must name its basis. ${COMMUNICATION_AUTHORIZATION_HELP}`,
      });
    return;
  }
  // Only an application's admitted human channel (service or matching app-grant) can omit agent
  // justification. A CLI or managed runtime cannot promote itself by supplying an actor label.
  if (
    (from.kind === 'service' ||
      (from.kind === 'app-grant' && origin.application?.applicationId === from.appId)) &&
    origin.actor === 'human' &&
    origin.assurance === 'application-attested' &&
    origin.application !== null
  )
    return;
  throw refusals.errors.COMMUNICATION_AUTHORIZATION_REQUIRED({
    message: `communicationAuthorization is required. ${COMMUNICATION_AUTHORIZATION_HELP}`,
  });
}

/** References are resolved on the originating host, never guessed from another host's absence. */
export function requireOriginatingBasis(
  from: ChatPrincipal,
  to: ChatTarget,
  evidence: CommunicationAuthorization | null | undefined,
  lookup: LocalMessageLookup | null,
  task: string | null = null,
  known: CorrespondenceRegistrations = {},
) {
  if (evidence == null) return undefined;
  if (evidence.basis === undefined)
    throw refusals.errors.COMMUNICATION_AUTHORIZATION_UNVERIFIED({
      message: `communicationAuthorization must name its basis. ${COMMUNICATION_AUTHORIZATION_HELP}`,
    });
  if (lookup === null) {
    if (evidence.basis !== 'user-instruction')
      throw refusals.errors.COMMUNICATION_AUTHORIZATION_UNVERIFIED({
        message:
          'Referenced authorization must be resolved on the originating host before transport',
      });
    return { authorization: evidence, sourceLetter: null };
  }
  return resolveCommunicationBasis(from, to, task, evidence, lookup, known);
}

/** File input keeps private quotes out of process arguments; reads have a fixed byte budget. */
export async function readCommunicationAuthorization(
  path: string,
): Promise<CommunicationAuthorizationInput> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('Expected a regular JSON file');
    const limit = 64 * 1024;
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await file.read(bytes, length, bytes.length - length, null);
      if (read.bytesRead === 0) break;
      length += read.bytesRead;
    }
    if (length > limit)
      throw new Error('Communication authorization file exceeds 64 KiB');
    return CommunicationAuthorizationInputSchema.parse(
      JSON.parse(bytes.subarray(0, length).toString('utf8')),
    );
  } finally {
    await file.close();
  }
}
