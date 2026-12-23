import { z } from 'zod';

/*
 * What a project looks like, as its own repository declares it in `.passport.json`. A session comes
 * with it, so whoever shows the session shows the project's face without reading the repository.
 *
 * The format is DevKit's (`stitchdevkit/project/browser`). It is written out here because the
 * declarations of the client package may name no package its consumers do not install;
 * `test/project-presentation.test.ts` holds the two to one shape.
 */

/** The largest picture a passport may name, by the passport format. */
const PRESENTATION_ASSET_MAX_BYTES = 262_144;

export const ProjectPictureSchema = z.object({
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .describe(
      'Of the picture as served; the same picture has the same digest on every machine.',
    ),
  bytes: z.int().positive().max(PRESENTATION_ASSET_MAX_BYTES),
  mediaType: z.enum([
    'image/avif',
    'image/jpeg',
    'image/png',
    'image/svg+xml',
    'image/webp',
  ]),
});
export type ProjectPicture = z.infer<typeof ProjectPictureSchema>;

export const ProjectPresentationSchema = z
  .object({
    /** An icon id for a consumer that has the set, such as `rocket` of Lucide. */
    icon: z.string().min(1).max(128).nullable(),
    /** A label for a tight place; the project's key stays its identity. */
    shortName: z.string().min(1).max(64).nullable(),
    /** Null when none is declared, and when it is of a kind this reader does not know: a daemon
     *  newer than its reader costs a session its picture, not the reader the whole list. */
    asset: ProjectPictureSchema.nullable().catch(null),
  })
  .describe(
    "The face of the session's project, from the `presentation` its repositories declare in `.passport.json`: of the checkout the session is in, else of the project's source, else of its first checkout that declares one. The picture is named by digest and read with `project.picture`. Absent when no checkout declares a face.",
  );
export type ProjectPresentation = z.infer<typeof ProjectPresentationSchema>;

export const ProjectPictureReadSchema = z
  .object({
    /** The fleet address of a session of the project; its own machine reads the picture. */
    address: z.string().min(1).max(256),
    /** The digest the session's `presentation.asset` names. */
    sha256: ProjectPictureSchema.shape.sha256,
  })
  .strict();

export const ProjectPictureResultSchema = ProjectPictureSchema.extend({
  base64: z.base64().max(Math.ceil(PRESENTATION_ASSET_MAX_BYTES / 3) * 4),
});
export type ProjectPictureResult = z.infer<typeof ProjectPictureResultSchema>;
