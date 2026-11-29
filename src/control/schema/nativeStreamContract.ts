import type { ContentRecord } from '../../content/schema.ts';
import { type ControlNativeSnapshot, ControlNativeSnapshotSchema } from './native.ts';
import {
  type CompactedRecord,
  compactContentRecords,
  droppedSources,
  keepNewest,
  keepOldest,
  largestFitting,
  strictlyAscendingUpTo,
} from './nativeStreamCompaction.ts';
import {
  type ControlNativeStreamFrame,
  ControlNativeStreamFrameSchema,
  controlNativeStreamFrameBytes,
  encodeControlNativeStreamCursor,
  NativeStreamFrameUnrepresentable,
  STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  utf8ByteLength,
} from './nativeStreamWire.ts';

export { compactContentRecords } from './nativeStreamCompaction.ts';
export {
  ControlNativeStreamCursorSchema,
  type ControlNativeStreamFrame,
  ControlNativeStreamFrameSchema,
  type ControlNativeStreamRequest,
  ControlNativeStreamRequestSchema,
  controlNativeStreamFrameBytes,
  createStitchMuxNativeStreamProfile,
  encodeControlNativeStreamCursor,
  NativeStreamFrameUnrepresentable,
  readControlNativeStreamCursor,
  STITCHMUX_NATIVE_STREAM_COMMAND,
  STITCHMUX_NATIVE_STREAM_HEARTBEAT_MS,
  STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES,
  STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES,
  STITCHMUX_NATIVE_STREAM_MAX_INPUT_BYTES,
  STITCHMUX_NATIVE_STREAM_PROFILE,
  StitchMuxNativeStreamProfileSchema,
} from './nativeStreamWire.ts';

function frameFits(frame: { channel: 'data'; data: string; cursor: string }): boolean {
  return (
    controlNativeStreamFrameBytes(frame) <= STITCHMUX_NATIVE_STREAM_MAX_FRAME_BYTES &&
    utf8ByteLength(frame.data) <= STITCHMUX_NATIVE_STREAM_MAX_CHUNK_BYTES
  );
}

function buildStreamFrame(
  native: ControlNativeSnapshot,
  fields: {
    records: readonly ContentRecord[];
    baseline: readonly ContentRecord[];
    pending: ControlNativeSnapshot['pending'];
    plan: ControlNativeSnapshot['plan'];
    subagents: ControlNativeSnapshot['subagents'];
    backgroundTasks: ControlNativeSnapshot['backgroundTasks'];
    scheduledWaits: ControlNativeSnapshot['scheduledWaits'];
    droppedRecords: number;
    droppedBaseline: number;
    reset?: ControlNativeSnapshot['reset'];
    sequence?: number;
  },
): { channel: 'data'; data: string; cursor: string } {
  const {
    plan: _initialPlan,
    subagents: _initialSubagents,
    backgroundTasks: _initialBackgroundTasks,
    scheduledWaits: _initialScheduledWaits,
    ...nativeBase
  } = native;
  const sequence = fields.sequence ?? native.sequence;
  const cursor = encodeControlNativeStreamCursor(native.target, {
    generation: native.generation,
    sequence,
  });
  return {
    channel: 'data' as const,
    data: JSON.stringify({
      ...nativeBase,
      sequence,
      reset: fields.reset === undefined ? native.reset : fields.reset,
      records: fields.records,
      baseline: fields.baseline,
      pending: fields.pending,
      ...(fields.plan === undefined ? {} : { plan: fields.plan }),
      ...(fields.subagents === undefined ? {} : { subagents: fields.subagents }),
      ...(fields.backgroundTasks === undefined ? {} : { backgroundTasks: fields.backgroundTasks }),
      ...(fields.scheduledWaits === undefined ? {} : { scheduledWaits: fields.scheduledWaits }),
      omittedRecords: native.omittedRecords + fields.droppedRecords + fields.droppedBaseline,
      omittedPending: native.omittedPending + (native.pending.length - fields.pending.length),
    }),
    cursor,
  };
}

/**
 * A frame that fits the budget the consumer enforces, coalescing contiguous delta runs before
 * shedding observation so per-delta JSON overhead never tears the beginning off a message.
 *
 * Oldest records go first, then baseline entries, each counted into `omittedRecords` — the same
 * order and the same accounting the buffer uses when it sheds under its own bounds. Pending
 * requests are shed last and only when nothing observational is left, because they are the one part
 * of the frame a human can act on. Sizes are measured rather than predicted: how much a record
 * costs on the remote transport depends on what its text contains, and the escaping ratio is not a
 * constant to multiply by.
 */
export function controlNativeStreamFrame(snapshot: unknown): ControlNativeStreamFrame {
  const native = ControlNativeSnapshotSchema.parse(snapshot);
  const direct = buildStreamFrame(native, {
    records: native.records,
    baseline: native.baseline,
    pending: native.pending,
    plan: native.plan,
    subagents: native.subagents,
    backgroundTasks: native.backgroundTasks,
    scheduledWaits: native.scheduledWaits,
    droppedRecords: 0,
    droppedBaseline: 0,
  });
  if (frameFits(direct)) return ControlNativeStreamFrameSchema.parse(direct);

  const sourceEntries: CompactedRecord[] =
    native.reset === null && native.records.length > 0
      ? compactContentRecords(native.records)
      : native.records.map((record) => ({ record, sourceCount: 1 }));

  let plan = native.plan;
  let subagents = native.subagents;
  let backgroundTasks = native.backgroundTasks;
  let scheduledWaits = native.scheduledWaits;

  const candidateFor = (
    keptRecords: readonly CompactedRecord[],
    baseline: readonly ContentRecord[],
    pending: ControlNativeSnapshot['pending'],
    nextPlan = plan,
    nextSubagents = subagents,
    nextBackgroundTasks = backgroundTasks,
    nextScheduledWaits = scheduledWaits,
  ) =>
    buildStreamFrame(native, {
      records: keptRecords.map((entry) => entry.record),
      baseline,
      pending,
      plan: nextPlan,
      subagents: nextSubagents,
      backgroundTasks: nextBackgroundTasks,
      scheduledWaits: nextScheduledWaits,
      droppedRecords: droppedSources(sourceEntries, keptRecords.length),
      droppedBaseline: native.baseline.length - baseline.length,
    });

  const fits = (
    keptRecords: readonly CompactedRecord[],
    baseline: readonly ContentRecord[],
    pending: ControlNativeSnapshot['pending'],
    nextPlan = plan,
    nextSubagents = subagents,
    nextBackgroundTasks = backgroundTasks,
    nextScheduledWaits = scheduledWaits,
  ) =>
    frameFits(
      candidateFor(
        keptRecords,
        baseline,
        pending,
        nextPlan,
        nextSubagents,
        nextBackgroundTasks,
        nextScheduledWaits,
      ),
    );

  const shedObservation = (pending: ControlNativeSnapshot['pending']) => {
    if (fits(sourceEntries, native.baseline, pending))
      return { records: sourceEntries, baseline: native.baseline };
    const records = keepNewest(
      sourceEntries,
      largestFitting(sourceEntries.length, (count) =>
        fits(keepNewest(sourceEntries, count), native.baseline, pending),
      ),
    );
    if (records.length > 0) return { records, baseline: native.baseline };
    const baseline = keepNewest(
      native.baseline,
      largestFitting(native.baseline.length, (count) =>
        fits(records, keepNewest(native.baseline, count), pending),
      ),
    );
    return { records, baseline };
  };

  let pending = native.pending;
  let { records, baseline } = shedObservation(pending);
  // Shed observational metadata before dropping actionable pending approvals so max-sized plans,
  // subagents, background tasks or scheduled waits never trip `NativeStreamFrameUnrepresentable`.
  if (!fits(records, baseline, pending) && scheduledWaits && scheduledWaits.length > 0) {
    const keepWaits = largestFitting(scheduledWaits.length, (count) =>
      fits(
        [],
        [],
        pending,
        plan,
        subagents,
        backgroundTasks,
        keepOldest(scheduledWaits ?? [], count),
      ),
    );
    scheduledWaits = keepOldest(scheduledWaits, keepWaits);
    ({ records, baseline } = shedObservation(pending));
  }
  if (!fits(records, baseline, pending) && backgroundTasks && backgroundTasks.length > 0) {
    const keepTasks = largestFitting(backgroundTasks.length, (count) =>
      fits(
        [],
        [],
        pending,
        plan,
        subagents,
        keepOldest(backgroundTasks ?? [], count),
        scheduledWaits,
      ),
    );
    backgroundTasks = keepOldest(backgroundTasks, keepTasks);
    ({ records, baseline } = shedObservation(pending));
  }
  if (!fits(records, baseline, pending) && subagents && subagents.length > 0) {
    const keepSubagents = largestFitting(subagents.length, (count) =>
      fits(
        [],
        [],
        pending,
        plan,
        keepOldest(subagents ?? [], count),
        backgroundTasks,
        scheduledWaits,
      ),
    );
    subagents = keepOldest(subagents, keepSubagents);
    ({ records, baseline } = shedObservation(pending));
  }
  if (!fits(records, baseline, pending) && plan !== undefined && plan !== null) {
    const activePlan = plan;
    const keepSteps = largestFitting(activePlan.steps.length, (count) =>
      fits(
        [],
        [],
        pending,
        { ...activePlan, steps: keepOldest(activePlan.steps, count) },
        subagents,
        backgroundTasks,
        scheduledWaits,
      ),
    );
    plan = keepSteps > 0 ? { ...activePlan, steps: keepOldest(activePlan.steps, keepSteps) } : null;
    ({ records, baseline } = shedObservation(pending));
  }
  if (!fits(records, baseline, pending)) {
    // Nothing observational is left and the frame is still over: what does not fit is the pending
    // list itself. Drop the newest requests and keep the oldest — the runtime blocks on the
    // earliest — then search again, so whatever content the freed budget now allows comes back
    // rather than staying shed for a reason that no longer applies.
    pending = keepOldest(
      native.pending,
      largestFitting(native.pending.length, (count) =>
        fits([], [], keepOldest(native.pending, count)),
      ),
    );
    ({ records, baseline } = shedObservation(pending));
  }
  const finalCandidate = candidateFor(records, baseline, pending);
  if (!frameFits(finalCandidate))
    // The size of the frame that could not be reduced further — not of the empty one, which is a
    // different quantity and would name a number nothing in this path ever measured.
    throw new NativeStreamFrameUnrepresentable(controlNativeStreamFrameBytes(finalCandidate));
  return ControlNativeStreamFrameSchema.parse(finalCandidate);
}

/**
 * Emit one or more transport-bounded frames for a single snapshot without skipping sequences or
 * dropping prefixes of messages that exceed the 32 KiB wire chunk ceiling when coalesced.
 *
 * When the snapshot fits in one frame (directly or after delta compaction), returns that single
 * frame. When an incremental catch-up (`reset: null`) or multi-item `baseline` exceeds one chunk,
 * paginates forward in strictly ascending `sequence` order so every page carries a real cursor and
 * every byte from byte zero arrives intact.
 */
export function controlNativeStreamFrames(snapshot: unknown): ControlNativeStreamFrame[] {
  const native = ControlNativeSnapshotSchema.parse(snapshot);
  const direct = buildStreamFrame(native, {
    records: native.records,
    baseline: native.baseline,
    pending: native.pending,
    plan: native.plan,
    subagents: native.subagents,
    backgroundTasks: native.backgroundTasks,
    scheduledWaits: native.scheduledWaits,
    droppedRecords: 0,
    droppedBaseline: 0,
  });
  if (frameFits(direct)) return [ControlNativeStreamFrameSchema.parse(direct)];

  if (
    native.reset === null &&
    native.records.length > 0 &&
    native.baseline.length === 0 &&
    strictlyAscendingUpTo(native.records, native.sequence)
  ) {
    const compactedAll = compactContentRecords(native.records);
    const singleCompacted = buildStreamFrame(native, {
      records: compactedAll.map((entry) => entry.record),
      baseline: [],
      pending: native.pending,
      plan: native.plan,
      subagents: native.subagents,
      backgroundTasks: native.backgroundTasks,
      scheduledWaits: native.scheduledWaits,
      droppedRecords: 0,
      droppedBaseline: 0,
    });
    if (frameFits(singleCompacted)) return [ControlNativeStreamFrameSchema.parse(singleCompacted)];

    const frames: ControlNativeStreamFrame[] = [];
    let index = 0;
    while (index < native.records.length) {
      const remaining = native.records.length - index;
      const buildPage = (count: number, deferOptionalMetadata: boolean) => {
        const slice = native.records.slice(index, index + count);
        const isLast = index + count === native.records.length;
        const pageSequence = isLast
          ? native.sequence
          : (slice[slice.length - 1]?.sequence ?? native.sequence);
        return buildStreamFrame(native, {
          records: compactContentRecords(slice).map((entry) => entry.record),
          baseline: [],
          pending: deferOptionalMetadata && !isLast ? [] : native.pending,
          plan: deferOptionalMetadata && !isLast ? undefined : native.plan,
          subagents: deferOptionalMetadata && !isLast ? undefined : native.subagents,
          backgroundTasks: deferOptionalMetadata && !isLast ? undefined : native.backgroundTasks,
          scheduledWaits: deferOptionalMetadata && !isLast ? undefined : native.scheduledWaits,
          droppedRecords: 0,
          droppedBaseline: 0,
          reset: null,
          sequence: pageSequence,
        });
      };
      let deferOptional = false;
      let count = largestFitting(remaining, (size) => frameFits(buildPage(size, false)));
      if (count === 0 && remaining > 1) {
        deferOptional = true;
        count = largestFitting(remaining - 1, (size) => frameFits(buildPage(size, true)));
      }
      if (count === 0) {
        frames.push(
          controlNativeStreamFrame({
            ...native,
            records: native.records.slice(index),
          }),
        );
        break;
      }
      frames.push(ControlNativeStreamFrameSchema.parse(buildPage(count, deferOptional)));
      index += count;
    }
    return frames;
  }

  if (
    native.reset !== null &&
    native.baseline.length > 1 &&
    native.records.length === 0 &&
    strictlyAscendingUpTo(native.baseline, native.sequence)
  ) {
    const frames: ControlNativeStreamFrame[] = [];
    let index = 0;
    while (index < native.baseline.length) {
      const remaining = native.baseline.length - index;
      const pageReset = index === 0 ? native.reset : 'gap';
      const buildPage = (count: number, deferOptionalMetadata: boolean) => {
        const slice = native.baseline.slice(index, index + count);
        const isLast = index + count === native.baseline.length;
        const pageSequence = isLast
          ? native.sequence
          : (slice[slice.length - 1]?.sequence ?? native.sequence);
        return buildStreamFrame(native, {
          records: [],
          baseline: slice,
          pending: deferOptionalMetadata && !isLast ? [] : native.pending,
          plan: deferOptionalMetadata && !isLast ? undefined : native.plan,
          subagents: deferOptionalMetadata && !isLast ? undefined : native.subagents,
          backgroundTasks: deferOptionalMetadata && !isLast ? undefined : native.backgroundTasks,
          scheduledWaits: deferOptionalMetadata && !isLast ? undefined : native.scheduledWaits,
          droppedRecords: 0,
          droppedBaseline: 0,
          reset: pageReset,
          sequence: pageSequence,
        });
      };
      let deferOptional = false;
      let count = largestFitting(remaining, (size) => frameFits(buildPage(size, false)));
      if (count === 0 && remaining > 1) {
        deferOptional = true;
        count = largestFitting(remaining - 1, (size) => frameFits(buildPage(size, true)));
      }
      if (count === 0) {
        frames.push(
          controlNativeStreamFrame({
            ...native,
            reset: pageReset,
            baseline: native.baseline.slice(index),
          }),
        );
        break;
      }
      frames.push(ControlNativeStreamFrameSchema.parse(buildPage(count, deferOptional)));
      index += count;
    }
    return frames;
  }

  return [controlNativeStreamFrame(native)];
}
