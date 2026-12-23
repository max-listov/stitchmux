import { z } from 'zod';
import { classicQuestion } from './forms.ts';
import {
  type ClassicMessage,
  type ClassicPart,
  classicAssistantInfo,
  classicOutcomeInfo,
  classicPermission,
  classicToolState,
  entryIdOfEvent,
  isFinalStep,
  textPartId,
  userRecord,
} from './messages.ts';
import {
  V2ErrorSchema,
  type V2Event,
  type V2Form,
  V2FormSchema,
  V2ModelRefSchema,
  V2PermissionSchema,
  V2TokensSchema,
  V2ToolStateSchema,
} from './wire.ts';

/** The shape `decodeOpenCodeEvent` (`protocol.ts`) reads. */
export interface ClassicEvent {
  type: string;
  properties: unknown;
}

const Id = z.string().min(1).max(256);
const Step = z.object({ sessionID: Id, assistantMessageID: Id });
const Ordinal = Step.extend({ ordinal: z.number().int().min(0) });
const Tool = Step.extend({ id: Id });

/** A map that forgets its oldest key past a bound; every map here is keyed by native identity. */
class Bounded<V> extends Map<string, V> {
  constructor(private limit = 512) {
    super();
  }
  override set(key: string, value: V): this {
    super.delete(key);
    super.set(key, value);
    while (this.size > this.limit) {
      const oldest = this.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    return this;
  }
}

interface StepEnd {
  completed?: number | undefined;
  finish?: string | undefined;
  tokens?: ClassicMessage['tokens'] | undefined;
}

interface StepState {
  sessionID: string;
  model: z.infer<typeof V2ModelRefSchema>;
  created: number;
  parentID: string | undefined;
}

/**
 * What the OpenCode 2.x stream and message store leave implicit, kept for the life of one server.
 *
 * Shared by every stream the server serves and by the message reads, because a reconnected stream
 * resumes mid-turn: the turn's user message was seen by the earlier stream or read from the store
 * at recovery, and the next step must still name it as its parent.
 */
export class OpenCodeV2State {
  /** Durable entry id → the user message that opened its turn. */
  readonly parents = new Bounded<string>();
  /** Session → the user message of its current turn. */
  readonly currentUser = new Bounded<string>(64);
  /** Session → whether its current turn already has its terminal record. */
  readonly ended = new Bounded<boolean>(64);
  readonly steps = new Bounded<StepState>(256);
  readonly tools = new Bounded<{ name: string; input?: Record<string, unknown> }>();
  readonly inbox = new Bounded<{
    text: string;
    files: { uri?: string | undefined; name?: string | undefined }[];
  }>(64);
  readonly permissionSessions = new Bounded<string>(128);
  readonly forms = new Bounded<V2Form>(128);

  /** Record a turn read from the store, so the stream continues it. */
  noteTurn(sessionID: string, userId: string, ended: boolean): void {
    this.currentUser.set(sessionID, userId);
    this.ended.set(sessionID, ended);
  }

  translate(event: V2Event): ClassicEvent[] {
    const at = event.created ?? Date.now();
    switch (event.type) {
      case 'session.inbox.enqueued': {
        const data = z
          .object({
            inboxID: Id,
            item: z.object({
              type: z.string(),
              payload: z
                .object({
                  text: z.string().optional(),
                  files: z
                    .array(
                      z.object({
                        uri: z.string().optional(),
                        name: z.string().optional(),
                      }),
                    )
                    .max(64)
                    .optional(),
                })
                .optional(),
            }),
          })
          .parse(event.data);
        if (data.item.type === 'user')
          this.inbox.set(data.inboxID, {
            text: data.item.payload?.text ?? '',
            files: data.item.payload?.files ?? [],
          });
        return [];
      }
      case 'session.inbox.delivered': {
        const data = z.object({ sessionID: Id, inboxID: Id }).parse(event.data);
        const item = this.inbox.get(data.inboxID);
        // Only a user message opens a turn; compaction and synthetic items are delivered here too.
        if (item === undefined) return [];
        this.inbox.delete(data.inboxID);
        this.noteTurn(data.sessionID, data.inboxID, false);
        const record = userRecord(
          data.sessionID,
          data.inboxID,
          at,
          item.text,
          item.files,
        );
        return [
          { type: 'message.updated', properties: { info: record.info } },
          ...record.parts.map((part) => ({
            type: 'message.part.updated',
            properties: { part },
          })),
        ];
      }
      case 'session.execution.started': {
        const data = z.object({ sessionID: Id }).parse(event.data);
        return [status(data.sessionID, { type: 'busy' })];
      }
      case 'session.step.started': {
        const data = Step.extend({
          model: V2ModelRefSchema,
          started: z.number().optional(),
        }).parse(event.data);
        const parentID = this.currentUser.get(data.sessionID);
        const step: StepState = {
          sessionID: data.sessionID,
          model: data.model,
          created: data.started ?? at,
          parentID,
        };
        this.steps.set(data.assistantMessageID, step);
        if (parentID !== undefined) this.parents.set(data.assistantMessageID, parentID);
        return [this.stepUpdated(data.assistantMessageID, step, {})];
      }
      case 'session.step.ended':
      case 'session.step.failed': {
        const data = Step.extend({
          finish: z.string().max(64).optional(),
          tokens: V2TokensSchema.optional(),
          error: V2ErrorSchema.optional(),
        }).parse(event.data);
        const step = this.steps.get(data.assistantMessageID);
        if (step === undefined) return [];
        const finish = event.type === 'session.step.failed' ? 'unknown' : data.finish;
        const info = this.stepInfo(data.assistantMessageID, step, {
          completed: at,
          finish,
          tokens: data.tokens,
        });
        if (isFinalStep(info)) this.ended.set(step.sessionID, true);
        return [{ type: 'message.updated', properties: { info } }];
      }
      case 'session.text.started':
      case 'session.reasoning.started': {
        const data = Ordinal.parse(event.data);
        const kind = event.type === 'session.text.started' ? 'text' : 'reasoning';
        return [
          partUpdated({
            id: textPartId(data.assistantMessageID, kind, data.ordinal),
            sessionID: data.sessionID,
            messageID: data.assistantMessageID,
            type: kind,
            text: '',
            time: { start: at },
          }),
        ];
      }
      case 'session.text.delta':
      case 'session.reasoning.delta': {
        const data = Ordinal.extend({ delta: z.string() }).parse(event.data);
        const kind = event.type === 'session.text.delta' ? 'text' : 'reasoning';
        return [
          {
            type: 'message.part.delta',
            properties: {
              sessionID: data.sessionID,
              messageID: data.assistantMessageID,
              partID: textPartId(data.assistantMessageID, kind, data.ordinal),
              field: 'text',
              delta: data.delta,
            },
          },
        ];
      }
      case 'session.text.ended':
      case 'session.reasoning.ended': {
        const data = Ordinal.extend({ text: z.string() }).parse(event.data);
        const kind = event.type === 'session.text.ended' ? 'text' : 'reasoning';
        return [
          partUpdated({
            id: textPartId(data.assistantMessageID, kind, data.ordinal),
            sessionID: data.sessionID,
            messageID: data.assistantMessageID,
            type: kind,
            text: data.text,
            time: { start: at, end: at },
          }),
        ];
      }
      case 'session.tool.input.started': {
        const data = Tool.extend({ name: z.string().min(1).max(128) }).parse(event.data);
        this.tools.set(data.id, { name: data.name });
        return [this.toolUpdated(data, { status: 'pending', input: {} })];
      }
      case 'session.tool.called': {
        const data = Tool.extend({
          input: z.record(z.string(), z.unknown()).optional(),
        }).parse(event.data);
        const tool = this.tools.get(data.id);
        if (tool === undefined) return [];
        if (data.input !== undefined) tool.input = data.input;
        return [this.toolUpdated(data, { status: 'running', input: tool.input ?? {} })];
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const data = Tool.extend({
          content: V2ToolStateSchema.shape.content,
          metadata: V2ToolStateSchema.shape.metadata,
          error: V2ErrorSchema.optional(),
        }).parse(event.data);
        const tool = this.tools.get(data.id);
        if (tool === undefined) return [];
        return [
          this.toolUpdated(
            data,
            classicToolState({
              status: event.type === 'session.tool.success' ? 'completed' : 'error',
              input: tool.input ?? {},
              content: data.content,
              metadata: data.metadata,
              error: data.error,
            }),
          ),
        ];
      }
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted': {
        const data = z
          .object({ sessionID: Id, error: V2ErrorSchema.optional() })
          .parse(event.data);
        const out: ClassicEvent[] = [];
        if (this.ended.get(data.sessionID) !== true && event.id !== undefined) {
          const id = entryIdOfEvent(event.id);
          const parentID = this.currentUser.get(data.sessionID);
          if (parentID !== undefined) this.parents.set(id, parentID);
          const outcome =
            event.type === 'session.execution.succeeded'
              ? 'succeeded'
              : event.type === 'session.execution.failed'
                ? 'failed'
                : 'interrupted';
          out.push({
            type: 'message.updated',
            properties: {
              info: classicOutcomeInfo(
                data.sessionID,
                id,
                at,
                outcome,
                data.error,
                parentID,
              ),
            },
          });
        }
        this.ended.set(data.sessionID, true);
        out.push(status(data.sessionID, { type: 'idle' }));
        return out;
      }
      case 'session.retry.scheduled': {
        const data = Step.extend({ attempt: z.number(), at: z.number() }).parse(
          event.data,
        );
        return [
          status(data.sessionID, { type: 'retry', attempt: data.attempt, next: data.at }),
        ];
      }
      case 'session.compaction.ended': {
        const data = z.object({ sessionID: Id }).parse(event.data);
        return [{ type: 'session.compacted', properties: { sessionID: data.sessionID } }];
      }
      case 'permission.asked': {
        const request = V2PermissionSchema.parse(event.data);
        this.permissionSessions.set(request.id, request.sessionID);
        return [{ type: 'permission.asked', properties: classicPermission(request) }];
      }
      case 'permission.replied': {
        const data = z.object({ sessionID: Id, requestID: Id }).parse(event.data);
        return [{ type: 'permission.replied', properties: data }];
      }
      case 'form.created': {
        const form = V2FormSchema.parse(
          z.object({ form: z.unknown() }).parse(event.data).form,
        );
        this.forms.set(form.id, form);
        return [{ type: 'question.asked', properties: classicQuestion(form) }];
      }
      case 'form.replied':
      case 'form.cancelled': {
        const data = z.object({ id: Id, sessionID: Id }).parse(event.data);
        return [
          {
            type:
              event.type === 'form.replied' ? 'question.replied' : 'question.rejected',
            properties: { sessionID: data.sessionID, requestID: data.id },
          },
        ];
      }
      default:
        return [];
    }
  }

  private stepUpdated(id: string, step: StepState, end: StepEnd): ClassicEvent {
    return {
      type: 'message.updated',
      properties: { info: this.stepInfo(id, step, end) },
    };
  }

  private stepInfo(id: string, step: StepState, end: StepEnd): ClassicMessage {
    return classicAssistantInfo(
      step.sessionID,
      { id, model: step.model, created: step.created, ...end },
      step.parentID,
    );
  }

  private toolUpdated(
    data: { sessionID: string; assistantMessageID: string; id: string },
    state: ClassicPart['state'],
  ): ClassicEvent {
    const tool = this.tools.get(data.id)?.name;
    return partUpdated({
      id: data.id,
      sessionID: data.sessionID,
      messageID: data.assistantMessageID,
      type: 'tool',
      ...(tool === undefined ? {} : { tool }),
      callID: data.id,
      ...(state === undefined ? {} : { state }),
    });
  }
}

const partUpdated = (part: ClassicPart): ClassicEvent => ({
  type: 'message.part.updated',
  properties: { part },
});

const status = (sessionID: string, value: unknown): ClassicEvent => ({
  type: 'session.status',
  properties: { sessionID, status: value },
});
