import type { PackagedFile } from '../packagedFile.ts';

/** What the app is compiled from. */
export interface DesktopSources {
  /** Swift source by file name. */
  files: Record<string, string>;
}

/**
 * The app's sources, carried inside the bundle as packed JSON of `DesktopSources`.
 *
 * The app is compiled on the machine it runs on, like the launcher beside it: it always matches the
 * installed StitchMux, needs no second download, and works without anybody's signing certificate.
 * Null here on purpose — a source checkout builds from its own files (`scripts/desktop/app.ts`), and
 * the release build replaces this module.
 */
export const DESKTOP_ARTIFACT: PackagedFile | null = null;
