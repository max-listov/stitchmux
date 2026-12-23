import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The faces of the invented projects: pictures made for them, as their own passports would name. */
const face = (project: string, name: string | null) => {
  const bytes = readFileSync(join(import.meta.dir, 'faces', `${project}.webp`));
  const asset = {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    mediaType: 'image/webp' as const,
  };
  return { project, bytes, presentation: { icon: null, shortName: name, asset } };
};
const FACES = [
  face('storefront', 'Storefront'),
  face('atlas', null),
  face('notes', null),
  face('reports', null),
];

export const faceOf = (project: string) => {
  const known = FACES.find((one) => one.project === project);
  return known === undefined ? {} : { presentation: known.presentation };
};

export function picture(sha256: string) {
  const known = FACES.find(({ presentation }) => presentation.asset.sha256 === sha256);
  if (known === undefined) throw new Error('No invented project has this picture');
  return { ...known.presentation.asset, base64: known.bytes.toString('base64') };
}
