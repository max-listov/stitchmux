import { useEffect, useMemo, useRef, useState } from 'react';
import { projectNames } from '../../session/project.ts';
import type { ProjectNames } from '../fleet.ts';

/** A declaration changes when somebody edits a repository's passport: rarely, and never urgently. */
const REFRESH_MS = 60_000;

const sameNames = (a: ProjectNames, b: ProjectNames): boolean =>
  a.size === b.size && [...a].every(([dir, name]) => b.has(dir) && b.get(dir) === name);

/**
 * The project each directory belongs to. `ready` is false until every directory has been asked
 * once, so the list is not drawn under headings that change a moment later.
 */
export function useProjects(
  dirs: readonly string[],
  known: ProjectNames,
): { names: ProjectNames; ready: boolean } {
  const [names, setNames] = useState(known);
  const wanted = useMemo(() => [...new Set(dirs)].sort(), [dirs]);
  const latest = useRef(wanted);
  latest.current = wanted;
  const key = useMemo(() => wanted.join('\n'), [wanted]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` IS the directories; the array itself is new on every render.
  useEffect(() => {
    let alive = true;
    const load = async (): Promise<void> => {
      const entries = await Promise.all(
        latest.current.map(
          async (dir) =>
            [
              dir,
              await projectNames(dir).then(
                ({ project }) => project ?? null,
                () => null,
              ),
            ] as const,
        ),
      );
      if (!alive) return;
      const next: ProjectNames = new Map(entries);
      setNames((current) => (sameNames(current, next) ? current : next));
    };
    void load();
    const id = setInterval(() => void load(), REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [key]);
  return { names, ready: wanted.every((dir) => names.has(dir)) };
}
