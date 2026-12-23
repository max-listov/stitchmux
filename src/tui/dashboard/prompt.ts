import { HARNESS_MARKS } from '../../inventory/harness.ts';
import type { AgentKind, ExternalSession } from '../../types.ts';
import type { FleetItem } from '../fleet.ts';
import { capabilityReasons, externalActionHint, writerSummary } from '../fleet.ts';
import { sanitize, wrapText } from '../format.ts';
import {
  clipLine,
  type Line,
  lineWidth,
  markSeg,
  type Segment,
  seg,
  spreadLine,
  TONE,
} from '../segments.ts';
import type { TreeRow } from './tree.ts';

/** What the bottom of the screen says: the question being answered, or what the keys do here. */

export type ConfirmAction = 'remove' | 'stop' | 'restart' | 'restart-all';

export type Mode =
  | { readonly kind: 'browse' }
  | { readonly kind: 'help' }
  | { readonly kind: 'search' }
  | { readonly kind: 'new'; readonly draft: string; readonly agent: AgentKind }
  | { readonly kind: 'message'; readonly name: string; readonly draft: string }
  | { readonly kind: 'confirm'; readonly action: ConfirmAction; readonly name: string }
  | { readonly kind: 'adopt'; readonly error: string | null };

export interface Notice {
  readonly text: string;
  readonly tone: 'busy' | 'good' | 'bad';
}

/** The key that confirms an action is also the key that asked for it. */
export const CONFIRM_KEY: Record<ConfirmAction, string> = {
  remove: 'D',
  stop: 's',
  restart: 'r',
  'restart-all': 'R',
};

const CONFIRM_TEXT: Record<ConfirmAction, { question: string; note: string }> = {
  remove: { question: 'remove', note: 'the conversation stays on disk' },
  stop: { question: 'stop', note: 'it is working right now' },
  restart: { question: 'restart', note: 'it is working right now' },
  'restart-all': { question: 'restart ALL', note: 'one at a time, conversations kept' },
};

const key = (name: string, does: string): Line => [
  seg(name, TONE.accent, true),
  seg(` ${does}`, TONE.muted),
];

const CARET = seg('▏', TONE.accent);
const MESSAGE_ROWS = 5;

/** The lines a mode draws above the key hints; empty while browsing. */
export function promptLines(options: {
  mode: Mode;
  query: string;
  defaultName: string;
  dir: string;
  adopt: ExternalSession | null;
  managedCount: number;
  width: number;
}): Line[] {
  const { mode, query, defaultName, dir, adopt, managedCount, width } = options;
  switch (mode.kind) {
    case 'browse':
    case 'help':
      return [];
    case 'search':
      return [
        [
          seg(' / ', TONE.accent, true),
          seg(query, TONE.bright),
          CARET,
          ...(query === ''
            ? [
                seg(
                  ' name, project, @profile, account, harness, model or state',
                  TONE.muted,
                ),
              ]
            : []),
        ],
      ];
    case 'new':
      return [
        [
          seg(' new session ', TONE.accent, true),
          seg(mode.draft === '' ? defaultName : mode.draft, TONE.bright, true),
          CARET,
          seg(' on ', TONE.muted),
          markSeg(HARNESS_MARKS[mode.agent]),
          seg(mode.agent, HARNESS_MARKS[mode.agent].color, true),
          seg(` in ${dir}`, TONE.muted),
        ],
      ];
    case 'message': {
      const title = ` to ${mode.name} › `;
      const room = Math.max(8, width - title.length - 2);
      const lines = mode.draft === '' ? [''] : wrapText(mode.draft, room);
      const shown = lines.slice(-MESSAGE_ROWS);
      return shown.map((text, index) => [
        seg(index === 0 ? title : ' '.repeat(title.length), TONE.accent, true),
        seg(text, TONE.bright),
        ...(index === shown.length - 1 ? [CARET] : []),
      ]);
    }
    case 'confirm': {
      const { question, note } = CONFIRM_TEXT[mode.action];
      const all = mode.action === 'restart-all';
      return [
        [
          seg(
            ` ${question} ${all ? `${managedCount} sessions` : mode.name}?`,
            mode.action === 'remove' ? TONE.bad : TONE.warn,
            true,
          ),
          seg(`  ${note}`, TONE.muted),
        ],
      ];
    }
    case 'adopt':
      return [
        [
          seg(' external ownership ', TONE.warn, true),
          seg(
            adopt === null
              ? 'the thread disappeared'
              : `${adopt.provider}@${adopt.host}${adopt.profile ? ` (${adopt.profile})` : ''} · ${adopt.threadId}`,
            TONE.muted,
          ),
        ],
        ...(adopt === null
          ? []
          : [
              [seg(` ${writerSummary(adopt)} · ${capabilityReasons(adopt)}`, TONE.muted)],
            ]),
        ...(mode.error === null ? [] : [[seg(` ${sanitize(mode.error)}`, TONE.bad)]]),
      ];
  }
}

/** What Enter does to the selected session, in the words of the state it is in. */
function openHint(item: FleetItem): string {
  switch (item.status.presence) {
    case 'sleeping':
      return 'wake & open';
    case 'stopped':
    case 'blocked':
      return item.row.running ? 'open' : 'start & open';
    default:
      return 'open';
  }
}

export interface HintState {
  readonly mode: Mode;
  readonly row: TreeRow | null;
  readonly adopt: ExternalSession | null;
  readonly canMessage: boolean;
  readonly inspecting: boolean;
  readonly searching: boolean;
}

function browseHints(state: HintState): Line[] {
  const { row, canMessage, inspecting, searching } = state;
  const common: Line[] = [
    ...(searching ? [key('esc', 'clear search')] : [key('/', 'search')]),
    key('1-5', 'group by'),
  ];
  if (inspecting) return [key('↑↓', 'scroll'), key('tab', 'back to the list'), ...common];
  if (row === null) return [key('n', 'new session'), ...common, key('x', 'external')];
  if (row.kind === 'group')
    return [
      key('space', row.folded ? 'unfold' : 'fold'),
      ...common,
      key('n', 'new session'),
    ];
  const { item } = row;
  if (item.ext !== null)
    return [
      [seg(externalActionHint(item.ext), TONE.accent)],
      ...common,
      key('x', 'hide external'),
    ];
  if (item.status.presence === 'archived') return [key('h', 'hide archived'), ...common];
  const up = item.row.running;
  return [
    key('↵', openHint(item)),
    ...(up ? [] : [key('w', item.row.sleeping ? 'wake only' : 'start only')]),
    ...(canMessage ? [key('m', 'message')] : []),
    ...(up && item.status.presence === 'idle' ? [key('z', 'sleep')] : []),
    ...common,
    ...(up ? [key('r', 'restart'), key('s', 'stop')] : []),
    key('i', 'inspector'),
  ];
}

function modeHints(state: HintState): Line[] {
  const { mode, adopt } = state;
  switch (mode.kind) {
    case 'browse':
      return browseHints(state);
    case 'help':
      return [key('?', 'close')];
    case 'search':
      return [key('↑↓', 'move'), key('↵', 'keep the filter'), key('esc', 'clear')];
    case 'new':
      return [key('↵', 'create & open'), key('tab', 'harness'), key('esc', 'cancel')];
    case 'message':
      return [key('↵', 'send'), key('esc', 'cancel')];
    case 'confirm':
      return [key(`y / ${CONFIRM_KEY[mode.action]}`, 'yes'), key('n / esc', 'no')];
    case 'adopt':
      return [
        ...(adopt?.capabilities.fork
          ? [key('f', 'fork, the original stays untouched')]
          : []),
        ...(adopt?.capabilities.terminateAndAdopt
          ? [key('t', 'take over, its program is stopped')]
          : []),
        ...(adopt?.capabilities.releaseAtSource
          ? [[seg('release it at the source first', TONE.muted)]]
          : []),
        key('esc', 'cancel'),
      ];
  }
}

/** The last line of the screen. Hints that do not fit are left out whole, and the way to the full
 *  list and out of the program never is. */
export function hintsLine(state: HintState, width: number): Line {
  const right: Line =
    state.mode.kind === 'browse'
      ? [...key('?', 'help'), seg('  '), ...key('q', 'quit'), seg(' ')]
      : [];
  const room = width - lineWidth(right) - 4;
  const left: Segment[] = [seg(' ')];
  for (const hint of modeHints(state)) {
    if (lineWidth(left) + lineWidth(hint) > room) break;
    left.push(...hint, seg('  '));
  }
  return spreadLine(left, right, width);
}

export function noticeLine(notice: Notice, spin: string, width: number): Line {
  const look = {
    busy: { mark: spin, tone: TONE.accent },
    good: { mark: '✓', tone: TONE.good },
    bad: { mark: '✖', tone: TONE.bad },
  }[notice.tone];
  return clipLine(
    [seg(` ${look.mark} `, look.tone, true), seg(sanitize(notice.text), TONE.soft)],
    width,
  );
}

const HELP: readonly (readonly [string, string])[] = [
  ['', 'FIND'],
  ['1 2 3 4 5', 'group by project, profile, harness, state, or not at all'],
  ['g', 'next grouping'],
  ['/', 'search; words narrow together: `docs @2 sleeping`'],
  ['↑ ↓  j k', 'move'],
  ['← →', 'fold and unfold a group, step between a session and its heading'],
  ['space', 'fold or unfold the group under the cursor'],
  ['h', 'show or hide archived sessions'],
  ['x', 'show or hide sessions running outside stitchmux'],
  ['', 'OPEN'],
  ['enter', 'open the session; a sleeping one is woken first, a stopped one started'],
  ['w', 'wake or start it and stay here'],
  ['m', 'type a message into it and stay here'],
  ['n', 'new session in the current directory'],
  ['', 'STEER'],
  ['z', 'put an idle session to sleep'],
  ['r  s', 'restart, stop'],
  ['p', 'pin or unpin: a pinned session is never put to sleep on its own'],
  ['R', 'restart every session, one at a time'],
  ['D', 'remove the session; its conversation stays on disk'],
  ['a', 'adopt a session running outside stitchmux'],
  ['', 'LOOK'],
  ['i', 'inspector on or off'],
  ['f', 'inspector over the whole screen'],
  ['tab', 'move between the list and the inspector'],
  ['pgup pgdn', 'a page up or down where the cursor is'],
  ['home end', 'the first and the last row; in the inspector, the whole conversation'],
  ['[ ]', 'narrower or wider list; the divider can be dragged too'],
  ['', 'MARKS'],
  [
    (['claude', 'codex', 'antigravity', 'opencode'] as const)
      .map((agent) => HARNESS_MARKS[agent].glyph)
      .join(' '),
    'Claude Code, Codex, Antigravity, OpenCode',
  ],
  ['◆ ↻', 'pinned · a restart would pick up changed settings'],
];

export const helpLines = (width: number): Line[] =>
  HELP.map(([name, does]) =>
    clipLine(
      name === ''
        ? [seg(` ${does}`, TONE.accent, true)]
        : [seg(`   ${name.padEnd(12)}`, TONE.bright), seg(does, TONE.muted)],
      width,
    ),
  );

interface TextKey {
  readonly backspace: boolean;
  readonly delete: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
}

/** One keystroke applied to a line being typed; null when the key is not text. */
export function typed(draft: string, input: string, key: TextKey): string | null {
  if (key.backspace || key.delete) return [...draft].slice(0, -1).join('');
  if (key.ctrl && input === 'u') return '';
  return input !== '' && !key.ctrl && !key.meta ? draft + input : null;
}
