import { z } from 'zod';
import { ContentProducer } from '../../content/producer.ts';
import { openCodeContextApi } from '../../context/opencode.ts';
import {
  applyContextCommands,
  NativeContextPump,
  observeContextCompletion,
} from '../../context/pump.ts';
import { recordRuntimeDiagnostic } from '../../runtime/diagnostics.ts';
import { emitRuntimeBoundaries } from '../../runtime/events.ts';
import { ManagedRuntimeStatusWriter } from '../../runtime/status.ts';
import type { MachineConfig, Session } from '../../types.ts';
import { isRecord } from '../../util/record.ts';
import { prepareOpenCodeCatalog } from './catalog.ts';
import { OpenCodeContentObserver } from './content.ts';
import { applyOpenCodeInput } from './input.ts';
import { applyOpenCodeInterrupt } from './interrupt.ts';
import { OpenCodeProjection } from './projection.ts';
import {
  OpenCodeMessageSchema,
  OpenCodePartSchema,
  OpenCodeStatusSchema,
} from './protocol.ts';
import { applyOpenCodeResponse } from './responses.ts';
import type { OpenCodeServer } from './server.ts';

const MessageSchema = z.object({
  info: OpenCodeMessageSchema,
  parts: z.array(OpenCodePartSchema).max(256),
});
const HistorySchema = z.array(MessageSchema).max(1);

/** Cold startup catalog and baseline reads can exceed a steady-state 5 s poll tick. */
const OPENCODE_OPEN_READ_TIMEOUT_MS = 15_000;

export type OpenCodeObserverStep =
  | 'event-stream'
  | 'open-catalog'
  | 'open-messages'
  | 'open-parent-message'
  | 'open-permissions'
  | 'open-questions'
  | 'open-status'
  | 'tick-status'
  | 'tick-response'
  | 'tick-interrupt'
  | 'tick-input';

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

export class OpenCodeObserverError extends Error {
  readonly step: OpenCodeObserverStep;
  readonly timedOut: boolean;
  constructor(step: OpenCodeObserverStep, cause: unknown) {
    const detail =
      cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
    super(`OpenCode observer ${step} failed: ${detail}`, { cause });
    this.name = 'OpenCodeObserverError';
    this.step = step;
    this.timedOut = isTimeoutError(cause);
  }
}

/** Bounded public status reason for an observer failure, carrying no raw provider payloads. */
export function openCodeObserverReason(error: unknown): string {
  if (error instanceof OpenCodeObserverError) {
    return `${error.timedOut ? 'observer-timeout' : 'observer-failed'}:${error.step}`;
  }
  if (isTimeoutError(error)) return 'observer-timeout';
  return 'disconnected';
}

export class OpenCodeConnection {
  readonly projection: OpenCodeProjection;
  private writer: ManagedRuntimeStatusWriter;
  private abort = new AbortController();
  private stream: Promise<void> | null = null;
  private failure: unknown = null;
  private admitting = true;
  private buffered: unknown[] = [];
  private bufferedBytes = 0;
  private emittedSequence = 0;
  private diagnostic = Promise.resolve();
  private content: ContentProducer;
  private contentObserver: OpenCodeContentObserver;
  private publishTimer: ReturnType<typeof setTimeout> | null = null;
  private contextCompletionSeen = 0;
  private contextCompletionApplied = 0;
  private contextPump: NativeContextPump;
  private openReadTimeoutMs: number;
  constructor(
    private m: MachineConfig,
    private session: Session,
    private server: OpenCodeServer,
    options: { openReadTimeoutMs?: number } = {},
  ) {
    this.openReadTimeoutMs = options.openReadTimeoutMs ?? OPENCODE_OPEN_READ_TIMEOUT_MS;
    this.projection = new OpenCodeProjection(m, session, server.child.pid, (error) => {
      this.diagnostic = this.diagnostic.then(() =>
        recordRuntimeDiagnostic(m, session.name, 'native-outcome', error),
      );
    });
    this.writer = new ManagedRuntimeStatusWriter(m, session);
    this.content = new ContentProducer(m, session, this.projection.snapshot().generation);
    this.contentObserver = new OpenCodeContentObserver(
      this.content.buffer,
      session.nativeSession?.id ?? '',
    );
    this.contextPump = new NativeContextPump((error) => {
      this.diagnostic = this.diagnostic.then(() =>
        recordRuntimeDiagnostic(m, session.name, 'native-context', error),
      );
    });
  }
  private async observeStep<T>(
    step: OpenCodeObserverStep,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof OpenCodeObserverError) throw error;
      throw new OpenCodeObserverError(step, error);
    }
  }
  async open(signal: AbortSignal): Promise<void> {
    const combined = AbortSignal.any([signal, this.abort.signal]);
    // Native status and event callbacks must not precede the first exact readable baseline.
    await this.content.writer.flushPending();
    combined.throwIfAborted();
    let sseError: unknown = null;
    const { stream } = await this.observeStep('event-stream', () =>
      this.server.client.event.subscribe(undefined, {
        signal: combined,
        sseMaxRetryAttempts: 1,
        onSseError: (error) => {
          sseError = error;
        },
      }),
    );
    this.stream = (async () => {
      try {
        for await (const event of stream) {
          if (this.admitting) {
            this.bufferedBytes += Buffer.byteLength(JSON.stringify(event));
            if (this.buffered.length >= 128 || this.bufferedBytes > 512 * 1024)
              throw new Error('Native admission event window exceeded');
            this.buffered.push(event);
          } else {
            this.projection.event(event);
            this.contentObserver.event(event);
            this.content.publish();
            this.queuePublish();
            if (
              event.type === 'session.compacted' &&
              isRecord(event.properties) &&
              event.properties.sessionID === this.session.nativeSession?.id
            ) {
              this.contextCompletionSeen++;
            }
          }
        }
        if (!combined.aborted) {
          throw new OpenCodeObserverError(
            'event-stream',
            sseError ?? new Error('Native event stream ended'),
          );
        }
      } catch (error) {
        const attributed =
          error instanceof OpenCodeObserverError
            ? error
            : new OpenCodeObserverError('event-stream', error);
        this.failure = attributed;
        this.projection.unavailable(openCodeObserverReason(attributed));
        await this.writer.write(this.projection.snapshot());
      }
    })();
    const sessionID = this.session.nativeSession?.id;
    if (!sessionID) throw new Error('Native continuation is missing');
    const readSignal = AbortSignal.any([
      combined,
      AbortSignal.timeout(this.openReadTimeoutMs),
    ]);
    await this.observeStep('open-catalog', () =>
      prepareOpenCodeCatalog(this.m, this.session, this.server.client, readSignal),
    );
    // Recovery observes only the current turn. Reading the whole conversation would repeat all
    // retained images and make startup cost depend on lifetime history. History has its own API.
    const history = await this.observeStep('open-messages', async () =>
      HistorySchema.parse(
        (
          await this.server.client.session.messages(
            { sessionID, limit: 1 },
            { signal: readSignal },
          )
        ).data,
      ),
    );
    const last = history[0];
    if (last?.info.role === 'assistant' && last.info.parentID) {
      const parentID = last.info.parentID;
      const parent = await this.observeStep('open-parent-message', async () =>
        MessageSchema.parse(
          (
            await this.server.client.session.message(
              { sessionID, messageID: parentID },
              { signal: readSignal },
            )
          ).data,
        ),
      );
      if (
        parent.info.role !== 'user' ||
        parent.info.id !== parentID ||
        parent.info.sessionID !== sessionID
      )
        throw new Error('Native recovery parent identity differs');
      history.unshift(parent);
    }
    for (const message of history) {
      this.projection.message(message.info, false);
      this.contentObserver.message(message.info);
      for (const part of message.parts) {
        this.projection.part(part);
        this.contentObserver.part(part);
      }
      this.projection.message(message.info);
    }
    const permissions = await this.observeStep('open-permissions', async () =>
      z
        .array(z.unknown())
        .max(128)
        .parse(
          (await this.server.client.permission.list(undefined, { signal: readSignal }))
            .data,
        ),
    );
    for (const request of permissions) this.projection.permission(request);
    const questions = await this.observeStep('open-questions', async () =>
      z
        .array(z.unknown())
        .max(128)
        .parse(
          (await this.server.client.question.list(undefined, { signal: readSignal }))
            .data,
        ),
    );
    for (const request of questions) this.projection.question(request);
    this.emittedSequence = this.projection.snapshot().sequence;
    for (const event of this.buffered) {
      this.projection.event(event);
      this.contentObserver.event(event);
    }
    this.buffered = [];
    this.bufferedBytes = 0;
    this.admitting = false;
    this.content.publish();
    await this.refresh(readSignal, 'open-status');
  }
  private queuePublish(): void {
    this.publishTimer ??= setTimeout(() => {
      this.publishTimer = null;
      void this.publish().catch((error) => {
        this.failure = error;
      });
    }, 50);
  }
  private async publish(): Promise<void> {
    await this.diagnostic;
    const snapshot = this.projection.snapshot();
    this.emittedSequence = emitRuntimeBoundaries(
      this.m,
      this.session,
      snapshot,
      this.emittedSequence,
    );
    await this.writer.write(snapshot);
  }
  private async refresh(
    signal: AbortSignal,
    step: 'open-status' | 'tick-status',
  ): Promise<void> {
    if (this.failure !== null) throw this.failure;
    const revision = this.projection.revision;
    const statuses = await this.observeStep(step, async () =>
      z
        .record(z.string(), OpenCodeStatusSchema)
        .parse((await this.server.client.session.status(undefined, { signal })).data),
    );
    this.projection.status(
      statuses[this.session.nativeSession?.id ?? ''] ?? { type: 'idle' },
      revision,
    );
    await this.publish();
  }
  async tick(signal: AbortSignal): Promise<void> {
    if (this.failure !== null) throw this.failure;
    await this.refresh(signal, 'tick-status');
    this.contextPump.start(
      AbortSignal.any([signal, this.abort.signal]),
      async (contextSignal) => {
        const api = openCodeContextApi(this.m, this.session, this.server.client);
        const generation = this.projection.snapshot().generation;
        const completion = this.contextCompletionSeen;
        if (completion !== this.contextCompletionApplied) {
          const marker = await api.compactionMarker(
            AbortSignal.any([contextSignal, AbortSignal.timeout(5_000)]),
          );
          if (marker === null)
            throw new Error('Completed native context marker is unavailable');
          await observeContextCompletion(this.m, this.session, generation, marker, () =>
            this.publishContextBoundary(),
          );
          this.contextCompletionApplied = completion;
        }
        await applyContextCommands(
          this.m,
          this.session,
          generation,
          api,
          contextSignal,
          () => this.publishContextBoundary(),
        );
      },
    );
    await this.observeStep('tick-response', () =>
      applyOpenCodeResponse(
        this.m,
        this.session,
        this.server.client,
        this.projection,
        signal,
      ),
    );
    await this.observeStep('tick-interrupt', () =>
      applyOpenCodeInterrupt(
        this.m,
        this.session,
        this.server.client,
        this.projection,
        signal,
      ),
    );
    await this.observeStep('tick-input', () =>
      applyOpenCodeInput(
        this.m,
        this.session,
        this.server.client,
        this.projection,
        signal,
      ),
    );
    await this.publish();
  }
  private async publishContextBoundary(): Promise<void> {
    this.content.buffer.resetContext();
    this.content.publish();
    await this.content.writer.flushPending();
  }
  async close(reason: string): Promise<void> {
    this.abort.abort();
    await this.contextPump.close();
    await this.stream;
    if (this.publishTimer !== null) {
      clearTimeout(this.publishTimer);
      this.publishTimer = null;
    }
    this.projection.unavailable(reason);
    await this.writer.write(this.projection.snapshot());
    await this.diagnostic;
    await this.content.close();
  }
}
