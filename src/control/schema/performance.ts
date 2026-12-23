import { z } from 'zod';
import { DaemonPerformanceSchema } from '../../monitoring/performanceSchema.ts';
import { defineContract, EmptyInputSchema } from './define.ts';
import { externalListContract } from './externalList.ts';

export const PerformanceConfigureSchema = z
  .object({ enabled: z.boolean(), reset: z.boolean().optional() })
  .strict();

export const performanceContract = defineContract(externalListContract.meta, {
  'daemon.performance': {
    method: 'POST',
    path: '/daemon/performance',
    effect: 'read',
    desc: 'Read daemon CPU windows without changing collection',
    input: EmptyInputSchema,
    output: DaemonPerformanceSchema,
    expose: ['HTTP', 'CLI', 'MCP'],
    tool: { name: 'performance' },
  },
  'daemon.performance.configure': {
    method: 'POST',
    path: '/daemon/performance/configure',
    effect: 'write',
    desc: 'Enable or disable daemon CPU collection; reset only on transition or explicit reset',
    input: PerformanceConfigureSchema,
    output: DaemonPerformanceSchema,
    expose: ['HTTP', 'CLI', 'MCP'],
    tool: { name: 'performance_configure' },
  },
});
