import { type LogSelection, selectRows } from '../../src/chat/fleetLog.ts';
import { present } from '../../test/helpers/present.ts';
import { ago, HERE, THERE, uuid } from './data.ts';
import type { Output } from './state.ts';

type Row = Output<'chat.log'>['rows'][number];

const PROGRAM: Record<string, string> = {
  'catalog-search': 'codex',
  'log-triage': 'codex',
  'atlas-routes': 'antigravity',
};
const address = (machine: string, session: string) =>
  `stitchmux/${PROGRAM[session] ?? 'claude'}@${machine}:${session}`;

function row(
  minutes: number,
  from: string,
  to: string,
  task: string | null,
  body: string,
  note = '',
): Row {
  return {
    messageId: uuid(`${body} ${minutes}`),
    sender: null,
    target: null,
    origin: {
      ingress: 'managed',
      actor: 'agent',
      assurance: 'runtime-identity',
      application: null,
    },
    notification: 'conversation',
    machine: HERE,
    registrationGeneration: null,
    ts: ago(minutes),
    kind: note.startsWith('NOT SENT') ? 'sent' : 'chat',
    from,
    to,
    task,
    body,
    note,
  };
}

const CHECKOUT = address(HERE, 'checkout-flow');
const SEARCH = address(HERE, 'catalog-search');
const DOCS = address(HERE, 'storefront-docs');
const TILES = address(HERE, 'atlas-tiles');
const ROUTES = address(HERE, 'atlas-routes');
const REPORTS = address(THERE, 'nightly-reports');

/** What was said about each part of a long piece of work, first one and then the other. */
const PARTS = [
  'the address form',
  'the coupon field',
  'the summary of an order',
  'the refund screen',
  'the empty basket',
  'the delivery dates',
];
const TALK: ReadonlyArray<(part: string) => string> = [
  (part) => `I changed ${part}. Please check that the guide still describes it.`,
  (part) =>
    `Checked ${part}. Two sentences were out of date:\n\n- the button is called **Continue** now\n- the error appears under the field\n\nBoth are corrected.`,
  (part) => `Thank you. One more thing about ${part}: the picture shows the old layout.`,
  (part) => `The picture of ${part} is taken again, in both themes.`,
];

const RECENT: readonly Row[] = [
  row(
    12,
    REPORTS,
    CHECKOUT,
    'monthly-totals',
    'Which rounding do the monthly totals use now? The report compares them with the bank export.',
  ),
  row(
    35,
    CHECKOUT,
    REPORTS,
    'monthly-totals',
    'Half-even, per order. The rule is written down in `docs/money.md`.\n\nThe export rounds per line, so expect differences of a cent on orders with several lines.',
  ),
  row(
    52,
    REPORTS,
    CHECKOUT,
    'monthly-totals',
    'The totals of June differ from the bank by 3 cents. Is that expected?',
  ),
  row(
    64,
    TILES,
    ROUTES,
    'hillshade',
    'The hillshade layer is ready at zoom 8–14. Routes can be drawn over it.',
  ),
  row(
    71,
    'owner',
    SEARCH,
    'search-guide',
    'Move the filters to the left, like on the category page.',
  ),
  row(
    190,
    SEARCH,
    DOCS,
    'search-guide',
    'The search page changed: the filters moved to the left. Please update the guide.',
  ),
  row(
    1500,
    ROUTES,
    'laptop:helper',
    null,
    'Is the elevation data ready?',
    'NOT SENT — the machine did not answer',
  ),
];

/** Longer than a page of the log, and than a page of one correspondence. */
const EARLIER: readonly Row[] = Array.from({ length: 420 }, (_, index) => {
  const say = present(TALK[index % TALK.length], 'a line of talk');
  const part = present(PARTS[Math.floor(index / TALK.length) % PARTS.length], 'a part');
  const [one, other] = index % 3 === 2 ? [SEARCH, CHECKOUT] : [CHECKOUT, DOCS];
  const [from, to] = index % 2 === 0 ? [one, other] : [other, one];
  return row(210 + index * 37, from, to, 'guide-of-checkout', say(part));
});
const OLDEST = row(
  20_000,
  address(THERE, 'log-triage'),
  TILES,
  null,
  'Your log has no errors.',
  'withdrawn before it was read',
);

const ALL = [...RECENT, ...EARLIER, OLDEST].sort((a, b) => a.ts.localeCompare(b.ts));

export const letters = (selection: LogSelection): Row[] => selectRows(ALL, selection);
