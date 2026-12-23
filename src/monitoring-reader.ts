/** Public resident monitoring API. Importing this module never starts a CLI or observer. */

import pkg from '../package.json' with { type: 'json' };

export {
  type ModelReason,
  ModelReasonSchema,
} from './monitoring/modelReasonSchema.ts';
export {
  MONITORING_CONFIG_MAX_BYTES,
  MONITORING_DEFAULT_TIMEOUT_MS,
  MONITORING_MAX_READERS,
  MONITORING_MAX_TIMEOUT_MS,
  type MonitoringReadOptions,
  readMonitoringStatus,
} from './monitoring/nativeRead.ts';
export {
  type MonitoringIdleSleep,
  MonitoringIdleSleepSchema,
  type MonitoringProfile,
  MonitoringProfileSchema,
  type MonitoringRead,
  MonitoringReadSchema,
  type MonitoringRow,
  type MonitoringRowRead,
  MonitoringRowReadSchema,
  MonitoringRowSchema,
  type MonitoringSnapshot,
  type MonitoringSnapshotRead,
  MonitoringSnapshotReadSchema,
  MonitoringSnapshotSchema,
  type MonitoringStep,
  MonitoringStepSchema,
  STATUS_MAX_AGE_MS,
  STATUS_MAX_BYTES,
  STATUS_MAX_ITEMS,
} from './monitoring/schema.ts';
export const MONITORING_READER_VERSION: string = pkg.version;
