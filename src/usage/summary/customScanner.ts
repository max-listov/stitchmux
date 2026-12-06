import { z } from 'zod';
import { withReadOnlySqlite } from '../../util/sqliteReadOnly.ts';
import { UsageFactSchema } from '../schema.ts';
import {
  isNonZeroTotals,
  parseTimestampMs,
  type ScannedFileOutcome,
  type ScannedUsageRecord,
} from './types.ts';

export const CUSTOM_PARSER_VERSION = 1;

const ContributionRowSchema = z.object({
  id: z.string().min(1),
  body: z.string().min(1),
});

/**
 * Scan one live-only usage ledger (`<stateDir>/usage/<uuid>.sqlite`) strictly read-only.
 * Filters strictly to `fact.runtime === 'custom'` so Claude SDK and OpenCode live ledgers sitting
 * in the same directory are never double-counted beside their native history stores.
 */
export function scanCustomLedgerDb(dbPath: string): ScannedFileOutcome {
  const records: ScannedUsageRecord[] = [];
  let malformed = 0;

  withReadOnlySqlite(
    dbPath,
    (db) => {
      const tables = new Set(
        (
          db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
            name: string;
          }>
        ).map((r) => r.name),
      );
      if (!tables.has('facts') || !tables.has('contributions')) return;

      const factRows = db.query('SELECT id, body FROM facts').all();
      const customFactMeta = new Map<string, { epoch: string }>();
      for (const raw of factRows) {
        const row = ContributionRowSchema.safeParse(raw);
        if (!row.success) {
          malformed++;
          continue;
        }
        try {
          const fact = UsageFactSchema.parse(JSON.parse(row.data.body));
          if (fact.runtime === 'custom') {
            customFactMeta.set(row.data.id, { epoch: fact.epoch });
          }
        } catch {
          malformed++;
        }
      }
      if (customFactMeta.size === 0) return;

      const contribRows = db.query('SELECT id, body FROM contributions').all();
      for (const raw of contribRows) {
        const row = ContributionRowSchema.safeParse(raw);
        if (!row.success) {
          malformed++;
          continue;
        }
        const meta = customFactMeta.get(row.data.id);
        if (!meta) continue;
        let parsed: z.infer<typeof UsageFactSchema>;
        try {
          parsed = UsageFactSchema.parse(JSON.parse(row.data.body));
        } catch {
          malformed++;
          continue;
        }
        const m = parsed.metrics;
        const cachedInputTokens = m.cacheReadTokens ?? 0;
        const cacheCreationTokens = m.cacheCreationTokens ?? 0;
        const rawInput = m.inputTokens ?? 0;
        const uncachedInputTokens =
          parsed.inputIncludesCache === true
            ? Math.max(0, rawInput - cachedInputTokens - cacheCreationTokens)
            : rawInput;
        const rawOutput = m.outputTokens ?? 0;
        const rawReasoning = m.reasoningTokens ?? 0;
        const outputTokens =
          parsed.outputIncludesReasoning === false
            ? rawOutput + rawReasoning
            : Math.max(rawOutput, rawReasoning);
        const reasoningTokens = Math.min(outputTokens, rawReasoning);
        const totals = {
          uncachedInputTokens,
          cachedInputTokens,
          cacheCreationTokens,
          cacheCreation1hTokens: 0,
          outputTokens,
          reasoningTokens,
        };
        const reportedCostUsd =
          parsed.cost !== null && parsed.cost.currency.toUpperCase() === 'USD'
            ? parsed.cost.value
            : null;
        if (!isNonZeroTotals(totals) && reportedCostUsd === null) continue;

        records.push({
          dedupeKey: `custom:${row.data.id}`,
          provider: 'custom',
          sessionId: meta.epoch,
          timestampMs: parseTimestampMs(parsed.at),
          model: parsed.model?.trim() || 'custom-unknown',
          rateModel: null,
          speed: 'standard',
          totals,
          reportedCostUsd,
        });
      }
    },
    { busyTimeoutMs: 1000 },
  );

  return { records, malformed };
}
