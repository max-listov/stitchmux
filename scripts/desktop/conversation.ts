import type { z } from 'zod';
import { messageParts } from '../../src/agent/transcript/messageParts.ts';
import { namedChange, stepOf } from '../../src/agent/transcript/step.ts';
import type { TranscriptEvent } from '../../src/context/transcriptEventSchema.ts';
import type { controlContract } from '../../src/control/schema/contract.ts';
import { ago, digest, HERE, type Invented, peerOf, THERE, uuid } from './data.ts';

type Answer = z.output<(typeof controlContract.endpoints)['transcript.read']['output']>;
export type StoredMessage = Answer['messages'][number];

const REVIEW = `The totals are wrong because the discount is applied **after** the tax. Two places do it:

1. \`cart/totals.ts\` adds the tax first, then subtracts the coupon.
2. \`checkout/summary.tsx\` repeats the same sum for the preview, so both screens agree on the wrong number.

\`\`\`ts
export function total(cart: Cart): Money {
  const net = discount(subtotal(cart), cart.coupon);
  return net.plus(tax(net, cart.region));
}
\`\`\`

| Cart | Before | After |
| --- | ---: | ---: |
| One item, no coupon | 24.00 | 24.00 |
| Two items, 10% coupon | 45.60 | 43.20 |
| Reduced rate | 31.80 | 30.90 |

> The receipt printed by the terminal is rounded per line. I left that as it is.

I made \`total()\` the only place that knows the order and removed the copy from the summary.`;

const base = {
  createdAt: null,
  text: null,
  title: null,
  toolName: null,
  toolCallId: null,
  status: null,
  rawType: null,
  done: true,
  result: null,
  input: null,
  image: null,
  usage: null,
  resultText: null,
  doneAt: null,
  agent: null,
} satisfies Partial<StoredMessage>;

/** A day of work on one task, told the way a real transcript stores it. */
function script(
  session: Invented,
): Array<Partial<StoredMessage> & Pick<StoredMessage, 'role' | 'kind'>> {
  const you = (text: string) => ({
    role: 'user' as const,
    kind: 'message' as const,
    text,
    sender: { verdict: 'person' as const, reason: 'Entered in the client' },
  });
  const says = (text: string) => ({
    role: 'assistant' as const,
    kind: 'message' as const,
    text,
  });
  const tool = (
    toolName: string,
    text: string,
    result: string,
    more: Partial<StoredMessage> = {},
  ) => ({
    role: 'tool' as const,
    kind: 'tool_call' as const,
    toolName,
    text,
    result,
    toolCallId: `call-${toolName}`,
    input: JSON.stringify({ command: text }),
    resultText: `${result}\n`,
    ...more,
  });
  const changed = (
    path: string,
    added: number | null,
    removed: number | null,
    change: 'created' | 'edited' | 'deleted' = 'edited',
  ) => ({ path: `/Users/user/code/storefront/${path}`, change, added, removed });
  const letter = (from: string, body: string, task: string | null, verified = true) => ({
    role: 'user' as const,
    kind: 'message' as const,
    text: body,
    sender: verified
      ? { verdict: 'session-letter' as const, reason: 'Found in the ledger' }
      : {
          verdict: 'unverifiable' as const,
          reason: 'No record of this letter in the ledger',
        },
    envelope: {
      kind: 'session-letter' as const,
      body,
      from: `stitchmux/claude@${from}`,
      peer: {
        agent: 'claude',
        machine: from.split(':')[0] ?? HERE,
        session: from.split(':')[1] ?? from,
        address: from,
        threadId: null,
      },
      application: null,
      channel: null,
      attributedAuthor: null,
      onBehalfOf: verified ? null : 'the release team',
      task,
      messageId: uuid(body),
      reply: null,
      delivery: null,
    },
  });
  return [
    you(
      'The total at checkout does not match the receipt when a coupon is used. Find out why and fix it.',
    ),
    {
      role: 'assistant',
      kind: 'thinking',
      text: 'The receipt and the checkout page compute the total separately. I should compare the order of discount and tax in both.',
    },
    tool('Grep', 'coupon', '7 files', { title: 'Search for the coupon' }),
    tool('Read', 'cart/totals.ts', '84 lines'),
    tool('Read', 'checkout/summary.tsx', '212 lines'),
    tool('Bash', 'bun test cart', '3 fail, 41 pass', { status: 'error' }),
    tool('Task', 'Check every place that adds tax', '4 places', {
      agent: {
        id: digest('tax').slice(0, 16),
        type: 'Explore',
        description: 'Check every place that adds tax',
        model: 'claude-haiku-5-5',
        state: 'finished',
        startedAt: ago(60),
        finishedAt: ago(58),
        toolCalls: 11,
        usage: null,
        available: true,
      },
    }),
    says(REVIEW),
    letter(
      `${THERE}:nightly-reports`,
      'Which rounding do the monthly totals use now? The report compares them with the bank export.',
      'monthly-totals',
    ),
    tool('Edit', 'cart/totals.ts', '+6 −14', {
      changes: [changed('cart/totals.ts', 6, 14)],
    }),
    tool('Bash', 'python3 scripts/drop-copy.py', '1 line', {
      changes: [
        changed('checkout/summary.tsx', 2, 19),
        changed('checkout/summary.test.tsx', 31, 0, 'created'),
        changed('docs/money.md', 12, 3),
        changed('docs/images/receipt.png', null, null, 'created'),
        changed('cart/legacy-total.ts', 0, 48, 'deleted'),
      ],
    }),
    tool('Bash', 'bun test', '188 pass'),
    tool(
      'Bash',
      `stitchmux msg ${THERE}:nightly-reports "$(cat answer.md)"`,
      'accepted',
      {
        letters: [
          {
            state: 'accepted',
            id: uuid('answer'),
            to: `${THERE}:nightly-reports`,
            peer: {
              agent: 'claude',
              machine: THERE,
              session: 'nightly-reports',
              address: `${THERE}:nightly-reports`,
              threadId: null,
            },
            task: 'monthly-totals',
            text: 'Half-even, once per order. The rule is in docs/money.md.',
          },
        ],
      },
    ),
    says(
      'Half-even, per order. I answered the reports session and added the rule to `docs/money.md`.\n\n- **Where it is:** `cart/totals.ts` calls `roundHalfEven(total, { per: "order", currency: cart.region.currency })`, and `checkout/summary.tsx` only shows what it returned.\n- **Checked:** `bun test cart checkout docs --coverage --reporter=dots` — `188 pass / 0 fail`.',
    ),
    letter('desk:retired-helper', 'Please also drop the old coupon table.', null, false),
    {
      role: 'user',
      kind: 'message',
      text: '<command-name>/compact</command-name><command-args></command-args>',
      sender: { verdict: 'harness', reason: 'Written by the client' },
    },
    {
      role: 'user',
      kind: 'image',
      text: '[Image]',
      image: {
        address: `${uuid('image')}#0`,
        mediaType: 'image/png',
        bytes: 48_000,
        digest: null,
        unavailable: 'too-large',
      },
    },
    {
      role: 'user',
      kind: 'message',
      text: 'The tests are green on the build machine.',
      sender: { verdict: 'routed-input', reason: 'Found in the ledger' },
      envelope: {
        kind: 'application-input',
        body: 'The tests are green on the build machine.',
        from: null,
        peer: null,
        application: 'planner',
        channel: 'builds',
        attributedAuthor: 'agent',
        onBehalfOf: null,
        task: null,
        messageId: uuid('planner'),
        reply: null,
        delivery: null,
      },
    },
    {
      role: 'user',
      kind: 'image',
      text: '[Image]',
      image: {
        address: `${uuid('screen')}#0`,
        mediaType: 'image/png',
        bytes: 48_000,
        digest: null,
        unavailable: null,
      },
    },
    you(
      `Before the next step, how I want the totals to work, so that nobody guesses again:\n\n${[
        'The discount comes first, then the tax, and the order is written in one place only.',
        'A coupon that ended stays visible and says when it ended.',
        'Rounding is half-even, once per order, never per line.',
        'The receipt and the screen show the same number, always.',
        'A refund uses the total of the order, not the prices of today.',
        'If the region is unknown, say so. Do not take the default one.',
      ].join('\n\n')}`,
    ),
    you(
      'Looks right. Add the screen for expired coupons as in this picture, then run the whole suite.',
    ),
    you(
      'The field ⟦1⟧ is too close to the button, and on the next screen ⟦2⟧ the total jumps when the coupon goes.\n\n⟦1–2⟧ gv k3m9x2p7',
    ),
    says(
      'Starting with the message itself: an expired coupon stays visible, struck through, with the date it ended.\n\n- the field keeps what was typed\n- the total never counts it\n- the button stays active',
    ),
    tool('Write', 'checkout/expired-coupon.tsx', '58 lines', {
      changes: [changed('checkout/expired-coupon.tsx', 58, 0, 'created')],
    }),
    ...(session.state === 'working'
      ? [
          {
            ...tool('Bash', 'bun run check', ''),
            done: false,
            result: null,
            resultText: null,
          },
        ]
      : []),
  ];
}

/** What the daemon adds to a stored message, by the same rules. */
function described(message: StoredMessage): StoredMessage {
  const { kind, role, text } = message;
  if (kind === 'tool_call') {
    const step = stepOf(message.toolName ?? '', message.input, text);
    const changes =
      message.changes ?? (message.done ? namedChange(step, message.result) : []);
    return { ...message, step, ...(changes.length === 0 ? {} : { changes }) };
  }
  if (role !== 'user' || kind !== 'message' || text === null || message.envelope)
    return message;
  const parts = messageParts(text);
  return parts.every(({ type }) => type === 'text') ? message : { ...message, parts };
}

const REPEATS = 40;
const stored = new Map<string, StoredMessage[]>();

/** The conversation of one session, long enough to be read page by page. */
function messagesOf(session: Invented): StoredMessage[] {
  const known = stored.get(session.name);
  if (known) return known;
  const lines = script(session);
  const messages: StoredMessage[] = [];
  for (let round = REPEATS; round > 0; round -= 1) {
    for (const line of round === 1
      ? lines
      : lines.filter((item) => item.done !== false)) {
      const seq = messages.length + 1;
      const minutes = (round - 1) * 190 + (lines.length - lines.indexOf(line)) * 3;
      messages.push(
        described({
          ...base,
          ...line,
          id: `${uuid(`${session.name} ${seq}`)}:0`,
          seq,
          createdAt: ago(minutes),
        }),
      );
    }
  }
  stored.set(session.name, messages);
  return messages;
}

export function append(
  session: Invented,
  message: Partial<StoredMessage> & Pick<StoredMessage, 'role' | 'kind'>,
): StoredMessage {
  const messages = messagesOf(session);
  const seq = messages.length + 1;
  const next = described({
    ...base,
    ...message,
    id: `${message.id ?? uuid(`${session.name} ${seq} ${Date.now()}`)}:0`,
    seq,
    createdAt: new Date().toISOString(),
  });
  messages.push(next);
  return next;
}
/** Marks the call that was running as finished, as a transcript does when the result arrives. */
export function finishTools(session: Invented): void {
  const messages = messagesOf(session);
  for (const [index, message] of messages.entries())
    if (!message.done)
      messages[index] = {
        ...message,
        done: true,
        result: 'exit 0',
        resultText: 'exit 0\n',
        doneAt: new Date().toISOString(),
      };
}

const PAGE = 200;
type Input = z.output<(typeof controlContract.endpoints)['transcript.read']['input']>;

export function transcript(
  session: Invented,
  input: Pick<Input, 'target' | 'tail'> & Partial<Input>,
): Answer {
  const all = input.agent
    ? messagesOf(session)
        .slice(0, 8)
        .map((message) => ({ ...message, id: `agent ${message.id}` }))
    : messagesOf(session);
  const last = all.length;
  let [first, end] = [Math.max(1, last - (input.tail ?? PAGE) + 1), last];
  if (input.before)
    [first, end] = [Math.max(1, input.before - (input.limit ?? PAGE)), input.before - 1];
  else if (typeof input.cursor === 'number')
    [first, end] = [
      input.cursor + 1,
      Math.min(last, input.cursor + (input.limit ?? 1000)),
    ];
  const messages = all.slice(first - 1, end);
  const count = (role: string) =>
    messages.filter((message) => message.role === role).length;
  return {
    target: peerOf(session),
    version: '0.0.0',
    generatedAt: new Date().toISOString(),
    session: {
      name: session.name,
      uuid: peerOf(session).threadId,
      rc: session.name,
      dir: session.dir,
      machine: session.machine ?? HERE,
    },
    source:
      session.name === 'atlas-import'
        ? {
            kind: 'none',
            path: '',
            available: false,
            error: 'native history unavailable',
          }
        : { kind: 'jsonl', path: '/invented.jsonl', available: true, error: null },
    cursor: { opaque: null, line: end, byteOffset: null, mtimeMs: null },
    window: {
      firstLine: messages.length ? first : last,
      lastLine: messages.length ? end : last,
      reachedStart: first <= 1,
      earlierFiles: session.name === 'scratch' ? 2 : 0,
    },
    stats: {
      messages: messages.length,
      user: count('user'),
      assistant: count('assistant'),
      toolCalls: count('tool'),
      thinking: 0,
    },
    messages: session.name === 'atlas-import' ? [] : messages,
  };
}

/** The same conversation as it is written: its end once, then what is new in it. */
export function* transcriptEvents(
  session: Invented,
  given: Map<string, StoredMessage>,
  input: { tail: number; agent: string | null },
): Generator<TranscriptEvent> {
  const answer = transcript(session, {
    target: peerOf(session),
    tail: input.tail,
    ...(input.agent === null ? {} : { agent: input.agent }),
  });
  const { source, window, messages, stats } = answer;
  if (!source.available) {
    if (given.size === 0) yield { type: 'unavailable', reason: source.error ?? 'none' };
    return;
  }
  const next = messages.filter((message) => given.get(message.id) !== message);
  const isOpen = given.size > 0;
  for (const message of messages) given.set(message.id, message);
  const totals = { stats, mtimeMs: answer.cursor.mtimeMs };
  if (!isOpen)
    yield {
      type: 'opened',
      conversation: session.name,
      session: answer.session,
      source,
      ...totals,
      window,
      messages,
      more: false,
    };
  else if (next.length > 0)
    yield {
      type: 'changed',
      ...totals,
      lastLine: window.lastLine,
      messages: next,
      removed: [],
      more: false,
    };
}
