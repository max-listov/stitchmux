import type { ExternalCapabilities, ExternalSession, WriterRuntime } from '../types.ts';

export function externalCapabilities(
  storage: 'stored' | 'missing' | 'unknown',
  evidence: 'observed' | 'none-observed' | 'unknown',
  runtime: WriterRuntime | null,
): ExternalCapabilities {
  const inspect = storage === 'stored';
  const attemptAdopt = storage === 'stored' && evidence !== 'observed';
  const fork = storage === 'stored';
  const terminateAndAdopt =
    storage === 'stored' && evidence === 'observed' && runtime?.kind === 'dedicated-cli';
  const releaseAtSource = evidence === 'observed';
  const reasons: string[] = [];
  if (!inspect)
    reasons.push(
      storage === 'unknown'
        ? 'storage could not be inspected'
        : 'no persisted transcript is available yet',
    );
  if (evidence === 'unknown') reasons.push('writer ownership could not be verified');
  if (evidence === 'observed' && !terminateAndAdopt) {
    reasons.push(
      'the live writer is shared, managed, self-owned, or has unknown ancestry',
    );
  }
  if (evidence === 'none-observed') {
    reasons.push('no writer was observed; adoption must still revalidate atomically');
  }
  return { inspect, attemptAdopt, fork, terminateAndAdopt, releaseAtSource, reasons };
}

export interface AntigravityCapabilitiesInput {
  storage: 'stored' | 'missing' | 'unknown';
  evidence: 'observed' | 'none-observed' | 'unknown';
  runtime: WriterRuntime | null;
  origin: ExternalSession['origin'];
  dir: string | null;
  ambiguousProfiles?: readonly string[];
}

export function antigravityExternalCapabilities(
  input: AntigravityCapabilitiesInput,
): ExternalCapabilities {
  const { storage, evidence, runtime, origin, dir } = input;
  const ambiguous = (input.ambiguousProfiles?.length ?? 0) > 1;
  const inspect = storage === 'stored';
  const isSubagent = origin === 'subagent';
  const hasDir = dir !== null;
  const hasVerifiedWriterIdentity =
    runtime !== null &&
    runtime.pid !== null &&
    runtime.startTime !== null &&
    runtime.processGroup !== null;
  const attemptAdopt =
    storage === 'stored' &&
    evidence === 'none-observed' &&
    !isSubagent &&
    hasDir &&
    !ambiguous;
  const terminateAndAdopt =
    storage === 'stored' &&
    evidence === 'observed' &&
    runtime?.kind === 'dedicated-cli' &&
    hasVerifiedWriterIdentity &&
    !isSubagent &&
    hasDir &&
    !ambiguous;
  const releaseAtSource = evidence === 'observed' && !isSubagent;
  const fork = false;
  const reasons: string[] = [];

  if (ambiguous && input.ambiguousProfiles) {
    reasons.push(
      `conversation exists in multiple Antigravity profiles (${input.ambiguousProfiles.join(', ')}); specify --profile to disambiguate`,
    );
  }
  if (!inspect) {
    reasons.push(
      storage === 'unknown'
        ? 'storage could not be inspected'
        : 'no persisted transcript is available yet',
    );
  }
  if (isSubagent) {
    reasons.push('subagent conversations cannot be adopted independently');
  }
  if (storage === 'stored' && !hasDir) {
    reasons.push('conversation has no persisted workspace directory');
  }
  if (evidence === 'unknown') {
    reasons.push('writer ownership could not be verified');
  }
  if (evidence === 'observed' && !terminateAndAdopt) {
    reasons.push(
      runtime?.kind === 'dedicated-cli' && !hasVerifiedWriterIdentity
        ? 'live writer identity (pid, startTime, processGroup) is incomplete'
        : 'the live writer is shared, managed, self-owned, or has unknown ancestry',
    );
  }
  if (evidence === 'none-observed') {
    reasons.push('no writer was observed; adoption must still revalidate atomically');
  }
  reasons.push('Antigravity ACP does not provide non-conflicting conversation fork');

  return { inspect, attemptAdopt, fork, terminateAndAdopt, releaseAtSource, reasons };
}
