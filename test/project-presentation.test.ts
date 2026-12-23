import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as devkit from 'stitchdevkit/project/browser';
import { z } from 'zod';
import { SessionIdentitySchema } from '../src/session/identitySchema.ts';
import {
  ProjectPictureSchema,
  ProjectPresentationSchema,
} from '../src/session/presentationSchema.ts';
import { directoryProject, projectPicture } from '../src/session/project.ts';
import { standIn } from './helpers/present.ts';

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const OTHER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 9]);
const digest = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

let root = '';
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stitchmux-face-')));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function checkout(name: string, passport: Record<string, unknown>): string {
  const dir = join(root, 'atlas', name);
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, '.passport.json'), JSON.stringify(passport));
  return dir;
}
const source = (extra: Record<string, unknown> = {}): string =>
  checkout('atlas', {
    identity: { repositoryId: 'acme/atlas', project: 'atlas', role: 'source' },
    ...extra,
  });
const half = (extra: Record<string, unknown> = {}): string =>
  checkout('atlas-work', {
    identity: { repositoryId: 'acme/atlas-work', project: 'atlas' },
    source: { repositoryId: 'acme/atlas' },
    ...extra,
  });
const face = async (dir: string) => (await directoryProject(dir)).presentation;

test('one face for every checkout of a project, and for the folder that holds them', async () => {
  const open = source();
  const work = half({ presentation: { version: 1, asset: 'face.png', shortName: 'At' } });
  writeFileSync(join(work, 'face.png'), PNG);
  const shown = {
    icon: null,
    shortName: 'At',
    asset: { sha256: digest(PNG), bytes: PNG.length, mediaType: 'image/png' as const },
  };
  expect(await face(work)).toEqual(shown);
  expect(await face(open)).toEqual(shown);
  expect(await face(join(root, 'atlas'))).toEqual(shown);
  const picture = await projectPicture(open, digest(PNG));
  expect(picture && Buffer.from(picture.base64, 'base64').equals(PNG)).toBe(true);
});

test("a checkout's own face comes before the project's others", async () => {
  const open = source({ presentation: { version: 1, icon: 'lucide:rocket' } });
  const work = half({ presentation: { version: 1, icon: 'lucide:wrench' } });
  expect((await face(open))?.icon).toBe('lucide:rocket');
  expect((await face(work))?.icon).toBe('lucide:wrench');
  expect((await face(join(root, 'atlas')))?.icon).toBe('lucide:rocket');
});

test('a rewritten picture is another picture, and the old digest no longer reads it', async () => {
  const open = source({ presentation: { version: 1, asset: 'face.png' } });
  writeFileSync(join(open, 'face.png'), PNG);
  expect((await face(open))?.asset?.sha256).toBe(digest(PNG));
  writeFileSync(join(open, 'next.png'), OTHER);
  renameSync(join(open, 'next.png'), join(open, 'face.png'));
  expect((await face(open))?.asset?.sha256).toBe(digest(OTHER));
  expect(await projectPicture(open, digest(PNG))).toBeNull();
  expect(await projectPicture(open, digest(OTHER))).not.toBeNull();
});

test('a picture outside the checkout, of another kind or too large is not a face', async () => {
  const open = source({
    presentation: { version: 1, icon: 'lucide:rocket', asset: 'face.png' },
  });
  writeFileSync(join(root, 'outside.png'), PNG);
  symlinkSync(join(root, 'outside.png'), join(open, 'face.png'));
  expect(await face(open)).toMatchObject({ icon: 'lucide:rocket', asset: null });
  expect(await projectPicture(open, digest(PNG))).toBeNull();

  rmSync(join(open, 'face.png'));
  writeFileSync(join(open, 'face.png'), 'not a picture');
  expect((await face(open))?.asset).toBeNull();

  writeFileSync(join(open, 'face.png'), Buffer.concat([PNG, Buffer.alloc(262_144)]));
  expect((await face(open))?.asset).toBeNull();

  writeFileSync(join(open, 'face.png'), PNG);
  expect((await face(open))?.asset?.sha256).toBe(digest(PNG));
});

test('a project without a face, and a directory without a passport, carry none', async () => {
  const open = source();
  half();
  expect(await face(open)).toBeUndefined();
  expect(await face(root)).toBeUndefined();
  // A checkout that names no project still says how it looks itself.
  const alone = checkout('alone', {
    presentation: { version: 1, icon: 'lucide:rocket' },
  });
  expect((await face(alone))?.icon).toBe('lucide:rocket');
  expect(await face(checkout('broken', { presentation: { icon: 7 } }))).toBeUndefined();
});

test("a session is given its product's name, by whichever checkout declares it", async () => {
  const open = source();
  const work = half({
    identity: {
      repositoryId: 'acme/atlas-work',
      project: 'atlas',
      productName: 'Atlas Go',
    },
  });
  expect(await directoryProject(open)).toMatchObject({
    project: 'atlas',
    productName: 'Atlas Go',
  });
  expect((await directoryProject(work)).productName).toBe('Atlas Go');
  half({
    identity: { repositoryId: 'acme/atlas-work', project: 'atlas', productName: 'Atlas' },
  });
  expect((await directoryProject(open)).productName).toBe('Atlas');
  half();
  expect(await directoryProject(open)).not.toHaveProperty('productName');
});

test("the contract's face is the one DevKit describes", () => {
  // Only what a reader may be handed: the wire allows a longer name than DevKit does today.
  const shape = (schema: z.ZodType) => {
    const { properties } = standIn<{
      properties: Record<string, unknown>;
    }>(z.toJSONSchema(schema));
    return Object.keys(properties).toSorted();
  };
  expect(shape(ProjectPresentationSchema)).toEqual(shape(devkit.ProjectFaceSchema));
  expect(shape(ProjectPictureSchema)).toEqual(shape(devkit.ProjectPictureSchema));
  expect(ProjectPictureSchema.shape.mediaType.options.toSorted()).toEqual(
    devkit.ProjectPictureSchema.shape.mediaType.options.toSorted(),
  );
  expect(ProjectPictureSchema.shape.bytes.maxValue).toBe(
    devkit.ProjectPictureSchema.shape.bytes.maxValue,
  );
  const longest = {
    icon: `${'a'.repeat(32)}:${'b'.repeat(64)}`,
    shortName: 'n'.repeat(32),
    asset: null,
  };
  expect(devkit.ProjectFaceSchema.parse(longest)).toEqual(
    ProjectPresentationSchema.parse(longest),
  );
});

test('a reader older than its daemon loses a picture it does not know, not the list', () => {
  const asset = { sha256: digest(PNG), bytes: PNG.length, mediaType: 'image/jxl' };
  const session = {
    address: 'host-a:api',
    machine: 'host-a',
    name: 'api',
    provider: 'claude',
    title: 'host-a-api',
    dir: '/work/api',
    repository: null,
    presentation: { icon: 'lucide:rocket', shortName: null, asset },
    archived: false,
    running: null,
    conversation: 'one',
    conversations: [{ id: 'one', current: true, firstAt: null, lastAt: null }],
    createdAt: null,
    lastActivityAt: null,
  };
  expect(SessionIdentitySchema.parse(session)).toMatchObject({
    presentation: { icon: 'lucide:rocket', asset: null },
  });
  // What a row IS stays strict: a broken address is a broken row, not a newer one.
  expect(SessionIdentitySchema.safeParse({ ...session, dir: 'api' }).success).toBe(false);
});
