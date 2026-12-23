import { LOG_FRAME_MAX_BYTES, LogFrameSchema } from '../../chat/feedSchema.ts';
import { TranscriptEventSchema } from '../../context/transcriptEventSchema.ts';
import {
  EXTERNAL_MAX_BYTES,
  ExternalStatusSnapshotSchema,
} from '../../external/residentSchema.ts';
import { WhoisEventSchema } from '../../session/identitySchema.ts';
import { ACCOUNT_WATCH_MAX_BYTES, AccountWatchSnapshotSchema } from '../host/schema.ts';
import { CONTROL_MAX_BYTES, ControlSnapshotSchema } from './core.ts';
import { defineContract } from './define.ts';
import {
  ControlNativeReadSchema,
  ControlNativeSnapshotSchema,
  ControlTranscriptWatchSchema,
} from './native.ts';
import { ChatFollowReadSchema, IdentityListReadSchema } from './reading.ts';
import { searchContract } from './searchContract.ts';

export const controlEventsContract = defineContract(
  { prefix: 'control-events', scope: 'local' },
  {
    watch: {
      method: 'GET',
      path: '/',
      desc: 'Subscribe to bounded absolute snapshots; reconnect establishes a fresh baseline',
      stream: {
        item: ControlSnapshotSchema,
        format: 'ndjson',
        maxFrameBytes: CONTROL_MAX_BYTES + 1024,
        heartbeatMs: 2000,
      },
    },
    watchAccounts: {
      method: 'GET',
      path: '/accounts',
      desc: 'Subscribe to local account and ProjectedPlanLimits snapshots scoped to the caller grant',
      stream: {
        item: AccountWatchSnapshotSchema,
        format: 'ndjson',
        maxFrameBytes: ACCOUNT_WATCH_MAX_BYTES + 1024,
        heartbeatMs: 2000,
      },
    },
    watchExternal: {
      method: 'GET',
      path: '/external',
      desc: 'Subscribe to prepared external native status, including unavailable and stale outcomes',
      stream: {
        item: ExternalStatusSnapshotSchema,
        format: 'ndjson',
        maxFrameBytes: EXTERNAL_MAX_BYTES + 1024,
        heartbeatMs: 2000,
      },
    },
    watchNative: {
      method: 'POST',
      path: '/native',
      desc: 'Subscribe to bounded native item frames; reset marks cursor resync',
      input: ControlNativeReadSchema,
      stream: {
        item: ControlNativeSnapshotSchema,
        format: 'ndjson',
        maxFrameBytes: CONTROL_MAX_BYTES + 1024,
        heartbeatMs: 2000,
      },
    },
    watchTranscript: {
      method: 'POST',
      path: '/transcript',
      desc: "A session's stored conversation, on any machine of the fleet: its recent end once, then each message that is new or says something else now. Earlier ones are read with transcript.read",
      input: ControlTranscriptWatchSchema,
      stream: {
        item: TranscriptEventSchema,
        format: 'ndjson',
        // A frame holds a mebibyte of messages, or one message of any length the limits allow.
        maxFrameBytes: 8 * 1024 * 1024,
        heartbeatMs: 2000,
      },
    },
    watchIdentities: {
      method: 'POST',
      path: '/identities',
      desc: 'Every session of the fleet once, then each change of its directory, project or conversation id; a machine line says a machine was read or could not be',
      input: IdentityListReadSchema,
      stream: {
        item: WhoisEventSchema,
        format: 'ndjson',
        maxFrameBytes: CONTROL_MAX_BYTES + 1024,
        heartbeatMs: 2000,
      },
    },
    watchChatLog: {
      method: 'POST',
      path: '/chat',
      desc: "This machine's chat log from a cursor it gave — each letter received and sent, as it is written; a machine frame first. Each frame carries the cursor to resume from",
      input: ChatFollowReadSchema,
      stream: {
        item: LogFrameSchema,
        format: 'ndjson',
        maxFrameBytes: LOG_FRAME_MAX_BYTES + 1024,
        heartbeatMs: 2000,
      },
    },
    ...searchContract.endpoints,
  },
);
