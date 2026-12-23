import type { BoundedAdmission } from 'stitchkit/application';
import type { ExternalStatusPublisher } from '../../external/residentPublisher.ts';
import type { runPeer } from '../../fleet/transport.ts';
import type { ListRow } from '../../inventory/rows.ts';
import type { DaemonPerformance } from '../../monitoring/performance.ts';
import type { createManagedSession } from '../../session/create.ts';
import type { MachineConfig } from '../../types.ts';
import type { PriceBook } from '../../usage/pricing/prices.ts';
import type { MachineUsageService } from '../../usage/summary/service.ts';
import type { readControlDirectory } from '../directories.ts';
import type { HostCatalogCache } from '../modelCatalogCache.ts';
import type { ControlPublisher } from '../publisher.ts';

export type ControlOperationDependencies = {
  createManagedSession?: typeof createManagedSession;
  assertExternalConfig?: () => void;
  peerRows?: () => readonly ListRow[] | Promise<readonly ListRow[]>;
  performance?: DaemonPerformance;
  measure?: <T>(name: string, run: () => T) => T;
  /** How a call reaches another machine; a test answers it with a second daemon. */
  runPeer?: typeof runPeer;
  /** Nudge the daemon's periodic observation pass after a session lifecycle mutation. */
  wakeObservation?: () => void;
  /** Nudge the daemon's chat delivery pass immediately when a due message is accepted. */
  wakeDelivery?: () => void;
  /** How a directory is listed; a test answers it with a listing that never returns. */
  readDirectory?: typeof readControlDirectory;
  /** Published API prices usage is reckoned with; without it, those that came with the build. */
  prices?: PriceBook;
  /** Resolve the live host machine config (reflecting newly created profiles without daemon restart). */
  currentMachine?: () => MachineConfig;
};

/** What every group of operations shares: the machine, the publishers, and the admissions created
 *  once for all of them — so a transport added later cannot add capacity or a second writer. */
export interface OperationContext {
  m: MachineConfig;
  publisher: ControlPublisher;
  external: ExternalStatusPublisher;
  mutations: BoundedAdmission;
  waits: BoundedAdmission;
  reads: BoundedAdmission;
  catalog: HostCatalogCache;
  machineUsage?: MachineUsageService;
  dependencies: ControlOperationDependencies;
}
