import { loadMachineConfig } from '../config/machine.ts';
import { createControlClient } from '../control/transport/client.ts';
import { controlSocket } from '../control/transport/socketPath.ts';
import { forwardIfRemote } from '../fleet/forward.ts';
import { fleetUsage } from '../usage/fleetUsage.ts';
import { UsageQuerySchema } from '../usage/schema.ts';
import { MachineUsageSummaryInputSchema } from '../usage/summarySchema.ts';
import { printLine } from '../util/stdout.ts';
import { parseFlags } from './flags.ts';

export async function cmdUsage(args: string[]): Promise<number> {
  try {
    const flags = parseFlags('usage', args, [0, 1]);
    const positionals = flags.positionals;
    const values = {
      json: flags.bool('json'),
      fleet: flags.bool('fleet'),
      summary: flags.bool('summary'),
      pace: flags.bool('pace'),
      resolution: flags.str('resolution'),
      provider: flags.list('provider'),
      model: flags.list('model'),
      'await-refresh': flags.bool('await-refresh'),
      'include-unattributed': flags.bool('include-unattributed'),
      machine: flags.str('machine'),
      since: flags.str('since'),
      until: flags.str('until'),
      timezone: flags.str('timezone'),
      cursor: flags.str('cursor'),
      'pipeline-cursor': flags.str('pipeline-cursor'),
      limit: flags.int('limit'),
    };
    if (values.pace) {
      const { json, pace, machine, ...others } = values;
      if (
        positionals.length > 0 ||
        Object.values(others).some((value) =>
          Array.isArray(value) ? value.length > 0 : value,
        )
      )
        throw new Error('--pace goes only with --machine and --json');
      const client = createControlClient({ socket: controlSocket(loadMachineConfig()) });
      try {
        const result = await client['usage.pace'](
          machine === undefined ? {} : { machine },
        );
        await printLine(JSON.stringify(result));
        return result.refreshing ? 2 : 0;
      } finally {
        await client.close();
      }
    }
    const summaryOnlyFlagsUsed =
      values.resolution !== undefined ||
      values.provider.length > 0 ||
      values.model.length > 0 ||
      values['await-refresh'] ||
      values['include-unattributed'] ||
      values.machine !== undefined;
    if (summaryOnlyFlagsUsed && !values.summary) {
      throw new Error(
        '--resolution, --provider, --model, --machine, --await-refresh and --include-unattributed require --summary',
      );
    }
    if (values.summary) {
      if (positionals.length > 0 || values.fleet) {
        throw new Error('--summary cannot be combined with a session address or --fleet');
      }
      if (
        values.cursor !== undefined ||
        values['pipeline-cursor'] !== undefined ||
        values.limit !== undefined
      ) {
        throw new Error(
          '--summary cannot be combined with --cursor, --pipeline-cursor or --limit',
        );
      }
      const input = MachineUsageSummaryInputSchema.parse({
        ...(values.since !== undefined ? { since: values.since } : {}),
        ...(values.until !== undefined ? { until: values.until } : {}),
        ...(values.timezone !== undefined ? { timezone: values.timezone } : {}),
        ...(values.resolution !== undefined ? { resolution: values.resolution } : {}),
        ...(values.provider.length > 0 ? { providers: values.provider } : {}),
        ...(values.model.length > 0 ? { models: values.model } : {}),
        ...(values.machine !== undefined ? { machine: values.machine } : {}),
        awaitRefresh: values['await-refresh'],
        includeUnattributed: values['include-unattributed'],
      });
      const m = loadMachineConfig();
      const client = createControlClient({ socket: controlSocket(m) });
      try {
        const result = await client['usage.summary'](input);
        await printLine(JSON.stringify(result));
        const incomplete =
          result.provisional ||
          result.refreshing ||
          result.truncated ||
          result.sources.some((s) => s.status !== 'ok' && s.status !== 'missing');
        return incomplete ? 2 : 0;
      } finally {
        await client.close();
      }
    }

    if (positionals.length > 1 || (values.fleet && positionals.length))
      throw new Error('Choose one address or --fleet');
    if (values.fleet && values.cursor)
      throw new Error(
        'A cursor belongs to one machine; continue that machine separately',
      );
    if (values['pipeline-cursor'] && !positionals.length)
      throw new Error('A pipeline cursor requires one exact address');
    const query = UsageQuerySchema.parse({
      since: values.since,
      until: values.until,
      timezone: values.timezone,
      limit: values.limit,
      cursor: positionals.length ? values.cursor : undefined,
      pipelineCursor: values['pipeline-cursor'],
    });
    const address = positionals[0];
    const m = loadMachineConfig();
    if (address) {
      const forwarded = await forwardIfRemote(address, 'usage', flags.flagArgs, { m });
      if (forwarded.done) return forwarded.code;
    }
    const client = createControlClient({ socket: controlSocket(m) });
    try {
      if (address) {
        const result = await client['usage.read']({ address, query });
        await printLine(JSON.stringify(result));
        return result.state === 'failed'
          ? 1
          : result.source !== 'readable' ||
              result.state !== 'ready' ||
              result.self.coverage !== 'full'
            ? 2
            : 0;
      }
      const local = await client['usage.list']({
        query,
        cursor: values.cursor ?? null,
        limit: query.limit,
      });
      if (!values.fleet) {
        await printLine(JSON.stringify(local));
        return local.nextCursor ||
          local.data.some((s) => s.state !== 'ready' || s.self.coverage !== 'full')
          ? 2
          : 0;
      }
      const answer = await fleetUsage(
        m,
        local,
        args.filter((a) => a !== '--fleet'),
      );
      await printLine(JSON.stringify(answer));
      return answer.coverage === 'partial' ? 2 : 0;
    } finally {
      await client.close();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
