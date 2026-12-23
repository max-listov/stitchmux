import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexProvider } from '../src/agent/codex/index.ts';
import {
  lastActivityMs,
  lastTranscriptMessage,
  sessionModel,
} from '../src/agent/index.ts';
import { readTailActivity } from '../src/agent/transcript/activity.ts';
import { loadMachineConfig } from '../src/config/machine.ts';
import { UNSEEN } from '../src/events/observe.ts';
import { MonitoringPublisher } from '../src/monitoring/publish.ts';
import { readMonitoringStatus } from '../src/monitoring/read.ts';
import { STATUS_MAX_AGE_MS } from '../src/monitoring/schema.ts';
import { validateLiveness } from '../src/monitoring/validate.ts';
import type { MachineConfig, Session } from '../src/types.ts';
import { readExternalUsage } from '../src/usage/external.ts';
import { readUsageFile } from '../src/usage/file.ts';
import {
  BACKGROUND_USAGE_SLICE_BYTES,
  USAGE_SLICE_BYTES,
  UsageQuerySchema,
} from '../src/usage/schema.ts';

describe('monitoring freshness under 35-session load', () => {
  test('shared tail+model read keeps 35 heavy transcripts fast and accurate', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchmux-freshness-'));
    try {
      const projectsDir = join(root, 'projects');
      const stateDir = join(root, 'state');
      const workspaceDir = join(root, 'work');
      mkdirSync(workspaceDir, { recursive: true });
      const encoded = realpathSync(workspaceDir).replace(/[^a-zA-Z0-9]/g, '-');
      const projectBucket = join(projectsDir, encoded);
      mkdirSync(projectBucket, { recursive: true });
      mkdirSync(stateDir, { recursive: true });

      const m: MachineConfig = {
        ...loadMachineConfig(),
        projectsDir,
        stateDir,
        rcPrefix: 'bench',
      };

      const assistantLine = `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-11-28T12:00:00.000Z',
        message: {
          id: 'msg_1',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: {
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_input_tokens: 50000,
          },
          content: [{ type: 'text', text: 'Ready.' }],
        },
      })}\n`;
      const padLine = `${JSON.stringify({
        type: 'progress',
        timestamp: '2026-11-28T12:00:01.000Z',
        data: { payload: 'x'.repeat(3800) },
      })}\n`;
      // ~4.26 MiB with >512 KiB trailing bookkeeping (150 lines) after the latest assistant turn,
      // forcing the 4 MiB rung while keeping the assistant turn inside the 400-line model scan.
      const payload = padLine.repeat(1000) + assistantLine + padLine.repeat(150);

      const sessions: Session[] = [];
      for (let i = 0; i < 35; i++) {
        const uuid = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
        writeFileSync(join(projectBucket, `${uuid}.jsonl`), payload);
        sessions.push({
          name: `s-${i}`,
          agent: 'claude',
          uuid,
          dir: workspaceDir,
          flags: [],
          resumeText: '',
          promptModules: [],
          archived: false,
          pinned: false,
        });
      }

      const publisher = new MonitoringPublisher();
      publisher.begin(m);
      const started = performance.now();
      const nowSec = Math.floor(Date.now() / 1000) - 60;
      for (const s of sessions) {
        const lastMsg = lastTranscriptMessage(s, m);
        const activity = lastActivityMs(s, m);
        const model = sessionModel(s, m);
        expect(lastMsg?.role).toBe('assistant');
        expect(activity).toBe(Date.parse('2026-11-28T12:00:00.000Z'));
        expect(model).toBe('claude-opus-4-6');
        publisher.sample(m, s, nowSec, null, { ...UNSEEN, running: true });
      }
      const elapsedMs = performance.now() - started;
      // Prior byte-iterator + duplicate 4 MiB tail/model reads took ~1.8s on idle hardware;
      // shared single-pass + native indexOf must stay well below the 10s snapshot TTL.
      expect(elapsedMs).toBeLessThan(2000);

      // Verify published snapshot is live and negative control past 10s TTL is stale/expired.
      const snapshot = await publisher.publish(m);
      expect(snapshot.sessions).toHaveLength(35);
      expect(snapshot.sessions.every((row) => row.model === 'claude-opus-4-6')).toBe(
        true,
      );
      const live = readMonitoringStatus(m);
      expect(live.status).toBe('live');

      const expiredAt = Date.parse(snapshot.observedAt) + STATUS_MAX_AGE_MS + 1;
      const stale = validateLiveness(snapshot, expiredAt);
      expect(stale).toEqual({
        protocol: 1,
        status: 'stale',
        reason: 'expired',
        snapshot: null,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('background usage indexing respects bounded per-tick slice smaller than full slice', () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchmux-usage-slice-'));
    try {
      const file = join(root, 'big.jsonl');
      const line = `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-11-28T12:00:00.000Z',
        message: {
          id: 'msg_1',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 10, output_tokens: 5 },
          content: [{ type: 'text', text: 'a'.repeat(1024) }],
        },
      })}\n`;
      // ~1.5 MiB: exceeds BACKGROUND_USAGE_SLICE_BYTES (512 KiB) while below USAGE_SLICE_BYTES (4 MiB)
      writeFileSync(file, line.repeat(1400));

      expect(BACKGROUND_USAGE_SLICE_BYTES).toBeLessThan(USAGE_SLICE_BYTES);
      const first = readUsageFile(
        'bench:s1',
        file,
        'claude',
        UsageQuerySchema.parse({}),
        true,
        BACKGROUND_USAGE_SLICE_BYTES,
      );
      expect(first.state).toBe('building');
      expect(first.indexedBytes).toBe(BACKGROUND_USAGE_SLICE_BYTES);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('widening for model skips redundant message parse when fast window already found activity', () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchmux-tail-widening-'));
    try {
      const file = join(root, 'codex.jsonl');
      const modelLine = `${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2' } })}\n`;
      const stepLine = `${JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-28T12:00:00.000Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'step' }],
        },
      })}\n`;
      // >120 trailing lines after turn_context so fast 120-line window finds activity but not model
      writeFileSync(file, modelLine + stepLine.repeat(200));

      let parseCalls = 0;
      const tail = readTailActivity(
        file,
        (lines, startLine, textLimit) => {
          parseCalls++;
          return codexProvider.parse(lines, startLine, textLimit);
        },
        undefined,
        codexProvider.lastModel,
      );
      expect(tail.lastModel).toBe('gpt-6.2');
      expect(tail.lastActivityMs).toBe(Date.parse('2026-11-28T12:00:00.000Z'));
      expect(parseCalls).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('external Codex usage background indexing forwards BACKGROUND_USAGE_SLICE_BYTES', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stitchmux-ext-usage-slice-'));
    try {
      const codexSessionsDir = join(root, 'sessions');
      const dayDir = join(codexSessionsDir, '2026', '11', '28');
      mkdirSync(dayDir, { recursive: true });
      const threadId = '66666666-6666-4666-8666-666666666666';
      const rollout = join(dayDir, `rollout-2026-11-28T00-00-00-${threadId}.jsonl`);
      const meta = `${JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: root, originator: 'codex_cli_rs' } })}\n`;
      const row = `${JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-11-28T12:00:00.000Z',
        payload: { type: 'agent_message', message: 'a'.repeat(1024) },
      })}\n`;
      writeFileSync(rollout, meta + row.repeat(1200));

      const m: MachineConfig = {
        ...loadMachineConfig(),
        stateDir: join(root, 'state'),
        codexSessionsDir,
        rcPrefix: 'bench',
      };
      const summary = await readExternalUsage(
        m,
        threadId,
        `bench:app/${threadId}`,
        UsageQuerySchema.parse({}),
        true,
        undefined,
        BACKGROUND_USAGE_SLICE_BYTES,
      );
      expect(summary.state).toBe('building');
      expect(summary.indexedBytes).toBe(BACKGROUND_USAGE_SLICE_BYTES);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
