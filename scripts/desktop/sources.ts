import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import type { DesktopSources } from '../../src/boot/desktop/artifact.ts';
import { swiftClient } from './client.ts';

const PROJECT = join(import.meta.dir, '..', '..', 'macos', 'StitchMuxDesktop');

/** Marks of the harnesses and of the companies behind the models. */
const MARKS: Readonly<Record<string, string>> = {
  claude: 'claude-color',
  codex: 'codex',
  opencode: 'opencode',
  antigravity: 'antigravity-color',
  openai: 'openai',
  deepseek: 'deepseek-color',
  gemini: 'gemini-color',
};
/** Twice the largest mark on a Retina display. */
const MARK_PIXELS = 72;

const draw = (svg: string, width: number) =>
  Buffer.from(
    new Resvg(svg, { fitTo: { mode: 'width', value: width } }).render().asPng(),
  ).toString('base64');

/**
 * The marks as Swift source, so the app needs no resource files. They are drawn here because AppKit
 * skips SVG filters and misreads compact arcs. A mark without its own colours takes the text's.
 */
function agentMarks(): string {
  const folder = join(
    dirname(Bun.resolveSync('@lobehub/icons-static-svg/package.json', import.meta.dir)),
    'icons',
  );
  const drawings = [
    ...Object.entries(MARKS).map(
      ([name, file]) => [name, join(folder, `${file}.svg`)] as const,
    ),
    // Ours in the menu bar, where a picture must be one colour and readable at 18 points.
    ['stitchmux', join(PROJECT, 'menu-bar.svg')] as const,
  ];
  const rows = drawings.map(([name, path]) => {
    const svg = readFileSync(path, 'utf8');
    return `    "${name}": (template: ${svg.includes('currentColor')}, png: "${draw(svg, MARK_PIXELS)}"),`;
  });
  return `/// Generated from @lobehub/icons-static-svg (MIT) and menu-bar.svg.
enum AgentMarks {
  static let all: [String: (template: Bool, png: String)] = [
${rows.join('\n')}
  ]
}
`;
}

/** Swift files under one folder, by name: the compiler wants the names of a module unique. */
export async function swiftFiles(folder: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for await (const path of new Bun.Glob('**/*.swift').scan({
    cwd: join(PROJECT, folder),
  })) {
    const name = basename(path);
    if (files[name] !== undefined) throw new Error(`Two Swift files are named ${name}`);
    files[name] = await Bun.file(join(PROJECT, folder, path)).text();
  }
  return files;
}

export async function desktopSources(): Promise<DesktopSources> {
  return {
    files: {
      ...(await swiftFiles('Sources')),
      'AgentMarks.swift': agentMarks(),
      ...swiftClient(),
    },
  };
}
