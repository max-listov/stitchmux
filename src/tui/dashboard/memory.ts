import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { ListRow } from '../../inventory/rows.ts';
import type { MachineConfig } from '../../types.ts';
import { writeEphemeralSnapshot } from '../../util/atomic.ts';
import { log } from '../../util/log.ts';
import type { ProjectNames } from '../fleet.ts';
import type { Notice } from './prompt.ts';
import { GROUPINGS, type Grouping } from './tree.ts';

/**
 * What the dashboard remembers.
 *
 * Opening a session ends the screen and coming back builds a new one, so where the reader was —
 * the cursor, the folds, the search — lives outside it for as long as the command runs. The two
 * choices of taste, how the list is grouped and whether the inspector is shown, outlive it.
 */
export interface DashboardMemory {
  selected: string | null;
  folded: ReadonlySet<string>;
  query: string;
  showArchived: boolean;
  top: number;
  grouping: Grouping;
  inspector: boolean;
  listWidth: number | null;
  /** The sessions last on screen, so that coming back starts from the list and not from nothing. */
  fleet: readonly ListRow[] | null;
  projects: ProjectNames;
  /** What happened while another screen had the terminal, said once on the way back. */
  notice: Notice | null;
}

const PreferencesSchema = z.object({
  grouping: z.enum(GROUPINGS),
  inspector: z.boolean(),
});

const preferencesPath = (m: Pick<MachineConfig, 'stateDir'>): string =>
  join(m.stateDir, 'dashboard.json');

function readPreferences(
  m: Pick<MachineConfig, 'stateDir'>,
): z.infer<typeof PreferencesSchema> {
  try {
    return PreferencesSchema.parse(JSON.parse(readFileSync(preferencesPath(m), 'utf8')));
  } catch {
    // Never saved, or not readable by this build: a preference, not data, so the default stands.
    return { grouping: 'project', inspector: true };
  }
}

export function openMemory(m: Pick<MachineConfig, 'stateDir'>): DashboardMemory {
  return {
    selected: null,
    folded: new Set(),
    query: '',
    showArchived: false,
    top: 0,
    listWidth: null,
    fleet: null,
    projects: new Map(),
    notice: null,
    ...readPreferences(m),
  };
}

export function savePreferences(
  m: Pick<MachineConfig, 'stateDir'>,
  memory: DashboardMemory,
): void {
  const { grouping, inspector } = memory;
  try {
    writeEphemeralSnapshot(
      preferencesPath(m),
      `${JSON.stringify({ grouping, inspector })}\n`,
    );
  } catch (error) {
    log.warn({ msg: 'dashboard preferences not saved', err: String(error) });
  }
}
