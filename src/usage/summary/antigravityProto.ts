const MAX_PROTO_DEPTH = 8;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const SIGNED_INT64_MIN = 1n << 63n;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export type ProtoValue = number | Uint8Array;
export type ProtoFields = Map<number, ProtoValue[]>;

/**
 * Known numeric Antigravity model enum IDs used only as fallback when explicit concrete model
 * strings (`f19` / `f12` / `f21` / `f8`) are absent.
 */
export const ANTIGRAVITY_MODEL_IDS: Record<number, string> = {
  246: 'gemini-2.5-pro',
  312: 'gemini-2.5-flash',
  313: 'gemini-2.5-flash-thinking',
  329: 'gemini-2.5-flash-thinking',
  330: 'gemini-2.5-flash-lite',
  281: 'claude-sonnet-4',
  282: 'claude-sonnet-4',
  290: 'claude-opus-4',
  291: 'claude-opus-4',
  333: 'claude-sonnet-4-5',
  334: 'claude-sonnet-4-5',
  340: 'claude-haiku-4-5',
  341: 'claude-haiku-4-5',
  342: 'gpt-oss-120b-medium',
  1016: 'gemini-3.1-pro',
  1018: 'gemini-3-flash-preview',
  1020: 'gemini-3.5-flash-medium',
  1021: 'gemini-3.1-flash-image',
  1026: 'claude-opus-4-6',
  1035: 'claude-sonnet-4-6',
  1036: 'gemini-3.1-pro',
  1037: 'gemini-3.1-pro',
  1047: 'gemini-3-flash-preview',
  1050: 'gemini-3.1-flash-lite',
  1071: 'gemini-3.6-flash-high',
  1072: 'gemini-3.6-flash-medium',
  1073: 'gemini-3.6-flash-low',
  1084: 'gemini-3-flash-preview',
  1132: 'gemini-3.5-flash-high',
  1133: 'gemini-3.5-flash-high',
  1187: 'gemini-3.5-flash-extra-low',
  1196: 'gemini-3.6-flash',
  1266: 'gemini-3.6-flash',
  1298: 'gemini-3.7-flash-high',
  1299: 'gemini-3.7-flash-medium',
  1300: 'gemini-3.7-flash-low',
  1301: 'gemini-3.7-flash-tiered',
  1318: 'gemini-3.8-flash-high',
  1319: 'gemini-3.8-flash-medium',
  1320: 'gemini-3.8-flash-low',
  1322: 'gemini-3.8-flash-tiered',
  1402: 'claude-opus-5-5',
  1417: 'gemini-4-argon',
  1418: 'gemini-4-argon',
  1419: 'gemini-4-argon',
  1427: 'gemini-4-carbon',
  1437: 'gemini-4-carbon',
  1525: 'gemini-4-hydrogen',
  1526: 'gemini-4-hydrogen',
  1527: 'gemini-4-hydrogen',
  1532: 'gemini-4-neon',
  1533: 'gemini-4-neon',
  1535: 'gemini-4-neon',
  1537: 'gemini-pro-orchestrator-neon',
  1667: 'gemini-pro-orchestrator',
  1669: 'gemini-4-hydrogen-orchestrator',
};

const ANTIGRAVITY_RATE_SUFFIX_RE =
  /-(?:extra-low|minimal|low|medium|xhigh|high|tiered|control|thinking|agent|orchestrator|trial|n|r)$/;

/** Normalize Antigravity model variants onto their pricing model alias. */
export function normalizeAntigravityRateModel(model: string): string | null {
  if (!model) return null;
  let base = model;
  for (;;) {
    const next = base.replace(ANTIGRAVITY_RATE_SUFFIX_RE, '');
    if (!next || next === base) break;
    base = next;
  }
  if (base.startsWith('-')) return null;
  const mapped = /^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
    ? 'gemini-3.5-flash'
    : model === 'gemini-pro-orchestrator'
      ? 'gemini-4-carbon'
      : base === 'gemini-3.7-flash-safety-le'
        ? 'gemini-3.7-flash'
        : base === 'gemini-pro-orchestrator-neon'
          ? 'gemini-4-neon'
          : base === 'gemini-pro-orchestrator-g1-pro'
            ? 'gemini-4-argon'
            : base === 'gemini-3-flash'
              ? 'gemini-3-flash-preview'
              : base;
  return mapped === model ? null : mapped;
}

function normalizeModelText(raw: string): string {
  if (!raw) return '';
  const normalized = raw
    .toLowerCase()
    .replace(/\s*\(([^)]*)\)\s*$/, '-$1')
    .replace(/\s+/g, '-');
  if (normalized.startsWith('claude-')) {
    return normalized
      .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, 'claude-$2-$1')
      .replaceAll('.', '-');
  }
  return normalized;
}

export function isConcreteModel(model: string): boolean {
  return (
    /^(?:gemini-\d|claude-(?:sonnet|opus|haiku|fable)-\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  );
}

/**
 * Minimal zero-dependency protobuf wire decoder with strict bounds, recursion depth limit,
 * and BigInt sentinel protection (negative int64 values such as `2^64 - 1` map to `0` / absent).
 */
export function decodeProtoFields(bytes: Uint8Array, depth = 0): ProtoFields {
  if (depth > MAX_PROTO_DEPTH) throw new Error('Protobuf recursion limit exceeded');
  let offset = 0;
  const result: ProtoFields = new Map();

  const readVarint = (): bigint => {
    let value = 0n;
    const start = offset;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error('Invalid protobuf varint');
      }
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) {
        if (offset <= start) throw new Error('Zero-advance protobuf varint');
        return value;
      }
    }
    throw new Error('Unterminated protobuf varint');
  };

  while (offset < bytes.length) {
    const rawTag = readVarint();
    if (rawTag <= 0n || rawTag > MAX_SAFE_BIGINT) throw new Error('Invalid protobuf tag');
    const tag = Number(rawTag);
    const fieldNumber = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (fieldNumber <= 0) throw new Error('Invalid protobuf field number');

    let value: ProtoValue | null = null;
    if (wireType === 0) {
      const v = readVarint();
      value = v >= SIGNED_INT64_MIN || v > MAX_SAFE_BIGINT ? 0 : Number(v);
    } else if (wireType === 1 || wireType === 5 || wireType === 2) {
      const rawLen = wireType === 2 ? readVarint() : wireType === 1 ? 8n : 4n;
      if (rawLen < 0n || rawLen > MAX_SAFE_BIGINT)
        throw new Error('Invalid protobuf length');
      const len = Number(rawLen);
      if (len > bytes.length - offset) throw new Error('Truncated protobuf field');
      if (wireType === 2) value = bytes.subarray(offset, offset + len);
      offset += len;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }

    if (value !== null) {
      const list = result.get(fieldNumber) ?? [];
      list.push(value);
      result.set(fieldNumber, list);
    }
  }
  return result;
}

export const protoNumber = (fields: ProtoFields, key: number): number => {
  const entry = fields.get(key)?.[0];
  return typeof entry === 'number' && Number.isFinite(entry) && entry >= 0 ? entry : 0;
};

const protoBytes = (fields: ProtoFields, key: number): Uint8Array | undefined => {
  const entry = fields.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};

export const protoNested = (
  fields: ProtoFields,
  key: number,
  depth: number,
): ProtoFields => {
  const raw = protoBytes(fields, key);
  return raw === undefined ? new Map() : decodeProtoFields(raw, depth + 1);
};

export const protoText = (fields: ProtoFields, key: number): string => {
  const raw = protoBytes(fields, key);
  if (raw === undefined) return '';
  try {
    return UTF8_DECODER.decode(raw).trim();
  } catch {
    return '';
  }
};

export const protoTimestampMs = (fields: ProtoFields): number | null => {
  const seconds = protoNumber(fields, 1);
  if (seconds <= 0) return null;
  const nanos = protoNumber(fields, 2);
  return seconds * 1000 + Math.floor(nanos / 1_000_000);
};

export interface DecodedAntigravityEntry {
  model: string;
  modelId: number;
  timestampMs: number | null;
  usages: ProtoFields[];
}

export function decodeMetadataBlob(
  raw: Uint8Array,
  isStep: boolean,
): DecodedAntigravityEntry {
  const root = decodeProtoFields(raw, 0);
  if (!isStep && protoBytes(root, 1) === undefined) {
    throw new Error('Missing Antigravity generation metadata');
  }
  const data = isStep ? root : protoNested(root, 1, 0);
  const modelHolder = isStep ? protoNested(data, 24, 1) : data;
  const primaryBytes = protoBytes(data, isStep ? 9 : 4);
  const primaryUsage = primaryBytes ? decodeProtoFields(primaryBytes, 2) : undefined;
  const usages: ProtoFields[] = primaryUsage ? [primaryUsage] : [];

  for (const retry of data.get(isStep ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) continue;
    const retryMsg = decodeProtoFields(retry, 2);
    const retryUsage = protoBytes(retryMsg, 2);
    if (retryUsage) usages.push(decodeProtoFields(retryUsage, 3));
  }

  const names = [
    protoText(modelHolder, isStep ? 12 : 19),
    protoText(modelHolder, isStep ? 8 : 21),
  ].map(normalizeModelText);
  const concrete = names.find(isConcreteModel);
  const usable = names.find((n) => n.length > 0 && !/^model[_-]/.test(n));
  const modelId =
    protoNumber(modelHolder, isStep ? 1 : 3) ||
    (primaryUsage ? protoNumber(primaryUsage, 1) : 0);

  const timestampMs = isStep
    ? (protoTimestampMs(protoNested(data, 8, 1)) ??
      protoTimestampMs(protoNested(data, 1, 1)))
    : protoTimestampMs(protoNested(protoNested(data, 9, 1), 4, 2));

  return {
    model: concrete ?? usable ?? '',
    modelId,
    timestampMs,
    usages,
  };
}

export function rememberModel(
  models: Map<number, string | null>,
  id: number,
  model: string,
): void {
  if (id <= 0 || !isConcreteModel(model)) return;
  const prev = models.get(id);
  if (prev === undefined) {
    models.set(id, model);
    return;
  }
  if (prev === model || prev === null) return;
  const canonPrev = normalizeAntigravityRateModel(prev) ?? prev;
  const canonModel = normalizeAntigravityRateModel(model) ?? model;
  if (canonPrev !== canonModel) {
    models.set(id, null);
  } else {
    models.set(id, canonModel);
  }
}
