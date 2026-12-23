import type { ProjectDescription } from 'stitchdevkit/project/browser';
import { loadOnDemand } from '../util/loadOnDemand.ts';
import type { ProjectPictureResult, ProjectPresentation } from './presentationSchema.ts';

/**
 * Whose a directory is, as an answer about a session carries it.
 *
 * The rules — which declaration counts, whose working half a checkout is, whose face is shown and
 * what picture is refused — are DevKit's, which defines the declaration (`.passport.json`): one
 * function answers for every program that shows a project, so none of them shows another one. It is
 * compiled into StitchMux, so a machine needs nothing else installed; and it remembers by the files
 * it read, so asking again on every pass costs a few `stat` calls.
 */
export interface DirectoryProject {
  /** `owner/name`: as the checkout declares it, else of its `origin`. */
  repository: string | null;
  /** The ones below are absent, not null, when nothing declares them. */
  project?: string;
  productName?: string;
  checkouts?: ProjectDescription['checkouts'];
  presentation?: ProjectPresentation;
}

// load-on-demand: it costs 35 ms, and most commands ask about no directory.
const devkit = () => loadOnDemand(() => import('stitchdevkit/project'));

export async function directoryProject(dir: string | null): Promise<DirectoryProject> {
  if (dir === null) return { repository: null };
  const { describeProject } = await devkit();
  const { repository, project, productName, checkouts, presentation } =
    await describeProject(dir);
  return {
    repository,
    ...(project === null ? {} : { project, checkouts }),
    ...(productName === undefined ? {} : { productName }),
    ...(presentation === null ? {} : { presentation }),
  };
}

/** Without the checkouts and the face: for an answer about one conversation of many. */
export async function projectNames(
  dir: string | null,
): Promise<Pick<DirectoryProject, 'repository' | 'project'>> {
  const { repository, project } = await directoryProject(dir);
  return { repository, ...(project === undefined ? {} : { project }) };
}

/** The picture a directory's project shows, when it still is the one the digest names. */
export async function projectPicture(
  dir: string,
  sha256: string,
): Promise<ProjectPictureResult | null> {
  const { readProjectPicture } = await devkit();
  const picture = await readProjectPicture(dir, sha256);
  if (picture === null) return null;
  const { content, ...named } = picture;
  return { ...named, base64: Buffer.from(content).toString('base64') };
}
