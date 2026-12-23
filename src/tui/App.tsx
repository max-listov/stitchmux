import { basename } from 'node:path';
import { useApp, useWindowSize } from 'ink';
import { useEffect, useMemo, useRef, useState } from 'react';
import { storedEntries } from '../conversation/entries.ts';
import { hasNativeRuntime, hasNoComposer } from '../runtime/modes.ts';
import { usesDirectSessionHost } from '../session/hostKind.ts';
import type { MachineConfig } from '../types.ts';
import { log } from '../util/log.ts';
import {
  bringUpSession,
  createSession,
  type Outcome,
  removeSessionFully,
  restartAllSessions,
  restartSession,
  runCommand,
  sendMessage,
  stopSession,
} from './actions.ts';
import { useInspectorLayout } from './components/Inspector.tsx';
import { useConversationView } from './conversation/useConversationView.ts';
import { useStoredConversation } from './conversation/useStoredConversation.ts';
import { type DashboardMemory, savePreferences } from './dashboard/memory.ts';
import {
  CONFIRM_KEY,
  type ConfirmAction,
  type Mode,
  type Notice,
  promptLines,
  typed,
} from './dashboard/prompt.ts';
import { bodyRows, canSplit, screenLayout, tableCapacity } from './dashboard/screen.ts';
import { GROUPINGS } from './dashboard/tree.ts';
import type { FleetItem } from './fleet.ts';
import { buildItems } from './fleet.ts';
import { useDiscover } from './hooks/useDiscover.ts';
import { useFleet } from './hooks/useFleet.ts';
import { useKeys } from './hooks/useKeys.ts';
import { useMouse } from './hooks/useMouse.ts';
import { useOpening } from './hooks/useOpening.ts';
import { useOwnership } from './hooks/useOwnership.ts';
import { useProjects } from './hooks/useProjects.ts';
import { useSessionList } from './hooks/useSessionList.ts';
import { useSpinner } from './hooks/useSpinner.ts';
import { withoutReasoning } from './native/timeline.ts';
import { DashboardView } from './views/DashboardView.tsx';

export type Intent = { type: 'quit' } | { type: 'attach'; name: string };

/** Bring a session up to where it can be opened. Replaced in tests, which have no agent to start. */
export interface Launcher {
  readonly bringUp: typeof bringUpSession;
  readonly create: typeof createSession;
}
const LAUNCHER: Launcher = { bringUp: bringUpSession, create: createSession };

/** How long the outcome of an action stays on screen. */
const NOTICE_MS = 8_000;

/** Rows of the conversation an arrow moves by. */
const SCROLL_ROWS = 2;
const bringingUp = (target: FleetItem): string =>
  `${target.row.sleeping ? 'waking' : 'starting'} ${target.row.session.name}…`;

export function App({
  m,
  memory,
  onIntent,
  launcher = LAUNCHER,
}: {
  m: MachineConfig;
  memory: DashboardMemory;
  onIntent: (i: Intent) => void;
  launcher?: Launcher;
}) {
  const { exit } = useApp();
  const { columns: cols, rows: termRows } = useWindowSize();
  // names whose tmux pane to capture each poll (rows on screen + the selected one); filled below
  // once the window is known. A ref so the poll reads the latest without re-subscribing.
  const liveNamesRef = useRef<Set<string> | undefined>(undefined);
  const {
    rows: fleet,
    loaded: answered,
    reload,
  } = useFleet(m, memory.fleet, liveNamesRef);
  const projects = useProjects(
    useMemo(() => fleet.map((row) => row.session.dir), [fleet]),
    memory.projects,
  );
  const loaded = answered && projects.ready;
  const [mode, setMode] = useState<Mode>({ kind: 'browse' });
  const [notice, setNotice] = useState<Notice | null>(memory.notice);
  const [inspector, setInspector] = useState(memory.inspector);
  const [zoomed, setZoomed] = useState(false);
  const [focus, setFocus] = useState<'list' | 'inspector'>('list');
  const [listWidth, setListWidth] = useState(memory.listWidth);

  // The screen opens on the managed fleet — what a person came here to steer. The local inventory
  // is a second, much longer list, so it is something you ASK for with `x`; `m.externalInventory`
  // stays the access policy for reading external content, not a preference about the first frame.
  const [externalOn, setExternalOn] = useState(false);
  const {
    list: discovered,
    scanning,
    failed: scanFailed,
    reload: reloadDiscover,
  } = useDiscover(externalOn && loaded);
  // Built once per answer: a spinner frame or a key must not walk hundreds of sessions again.
  const items = useMemo(
    () => (loaded ? buildItems(fleet, discovered, m.rcPrefix, projects.names) : []),
    [loaded, fleet, discovered, m.rcPrefix, projects.names],
  );

  const ownership = useOwnership(m, {
    ask: (error) => setMode({ kind: 'adopt', error }),
    done: (name) => {
      reload();
      reloadDiscover();
      setMode({ kind: 'browse' });
      setNotice({ tone: 'good', text: `${name} is managed by stitchmux now` });
    },
  });

  const defaultName = `cc-${basename(process.cwd())}`;
  const managed = items.filter((item) => !item.external);
  const [query, setQuery] = useState(memory.query);
  const prompt = promptLines({
    mode,
    query,
    defaultName,
    dir: process.cwd(),
    adopt: ownership.snapshot,
    managedCount: managed.length,
    width: cols,
  });
  const capacity = tableCapacity(termRows, prompt.length);
  const list = useSessionList(items, query, capacity, memory, loaded);
  const { row, top, rows, grouping } = list;
  // Measured over every session, not over what a search left: columns must not jump while typing.
  const layout = useMemo(
    () => screenLayout({ items, grouping, cols, inspector, zoomed, listWidth }),
    [items, grouping, cols, inspector, zoomed, listWidth],
  );
  const item = row?.kind === 'session' ? row.item : null;
  const session = item !== null && !item.external ? item.row.session : null;
  const hasPane =
    item !== null &&
    session !== null &&
    item.row.running &&
    (!usesDirectSessionHost(m, session) || item.row.tmux !== null);
  const canMessage = hasPane && session !== null && !hasNoComposer(session);
  const inspecting = layout.inspectorWidth !== null && (focus === 'inspector' || zoomed);

  // What the reader is looking at: the rows in the window and the one under the cursor.
  const onScreen = [
    ...rows.slice(top, top + capacity),
    ...(row === null ? [] : [row]),
  ].flatMap((entry) => (entry.kind === 'session' ? [entry.item] : []));
  const height = bodyRows(termRows, prompt.length);
  const pane = useInspectorLayout(row, layout.inspectorWidth ?? cols, height);
  const rowKey = row?.key ?? null;
  const reading = layout.inspectorWidth !== null && pane.conversation > 0;
  const stored = useStoredConversation(
    m,
    reading ? (item?.row.session ?? null) : null,
    item === null ? '' : `${item.row.state}:${item.row.lastActivityMs}`,
  );
  const { detail, showReasoning } = m.terminalClient;
  const messages = stored.history?.messages;
  const entries = useMemo(() => {
    const { entries: all } = storedEntries(messages ?? []);
    return showReasoning ? all : withoutReasoning(all);
  }, [messages, showReasoning]);
  const conversation = useConversationView({
    conversation: rowKey ?? '',
    entries,
    history: stored.history,
    older: stored.older,
    width: pane.cols,
    height: pane.conversation,
    detail,
  });
  const page = Math.max(1, pane.conversation - 1);

  // Animate the spinner only when something on screen is working — otherwise the whole tree would
  // re-render 5×/s for nothing (idle fleet = static frame, zero churn). See useSpinner.
  const busy = notice?.tone === 'busy';
  const spin = useSpinner(
    onScreen.some((it) => it.status.active) ||
      !loaded ||
      (scanning && discovered.length === 0) ||
      conversation.loading ||
      busy,
  );

  // Which panes the poll captures: the rows on screen and the selected one. The rest reuse their
  // cached scan — fewer tmux forks per tick. Recomputed every render so scrolling refreshes it.
  liveNamesRef.current = new Set(
    onScreen.filter((it) => !it.external).map((it) => it.row.session.name),
  );

  useEffect(() => {
    Object.assign(memory, { inspector, listWidth });
    if (loaded) Object.assign(memory, { fleet, projects: projects.names });
  }, [memory, inspector, listWidth, loaded, fleet, projects.names]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: The two choices are the trigger; `memory` already holds them.
  useEffect(() => savePreferences(m, memory), [grouping, inspector]);

  useEffect(() => {
    memory.notice = null;
    if (notice === null || notice.tone === 'busy') return;
    const id = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(id);
  }, [memory, notice]);

  const dividerActive = useMouse(
    true,
    {
      tableWidth: layout.tableWidth,
      split: layout.columns !== null && layout.inspectorWidth !== null,
      grouping,
      top,
      count: rows.length,
      capacity,
    },
    {
      scrollList: list.scrollBy,
      scrollInspector: conversation.scrollBy,
      pickRow: (index) => {
        setFocus('list');
        // A press on the heading the cursor is already on folds it: the mark is what was aimed at.
        if (index === list.cursor) list.toggleHeading();
        else list.select(index);
      },
      pickGrouping: list.setGrouping,
      focusInspector: () => setFocus('inspector'),
      resizeList: setListWidth,
    },
  );

  const opening = useOpening({
    place: { rowKey, browsing: mode.kind === 'browse' },
    onOpen: (name) => onIntent({ type: 'attach', name }),
    say: setNotice,
    reload,
  });

  /** Run an action, say that it runs, then say how it ended. */
  const act = (doing: string, work: Promise<Outcome>): void => {
    log.info({ msg: 'dashboard action', doing });
    setNotice({ tone: 'busy', text: doing });
    void work
      .catch((error: unknown) => ({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      }))
      .then(({ ok, text }) => {
        setNotice({ tone: ok ? 'good' : 'bad', text });
        reload();
      });
  };

  const perform = (action: ConfirmAction, name: string) => {
    setMode({ kind: 'browse' });
    switch (action) {
      case 'remove':
        return act(
          `removing ${name}…`,
          removeSessionFully(m, name).then(() => ({ ok: true, text: `${name} removed` })),
        );
      case 'stop':
        return act(
          `stopping ${name}…`,
          stopSession(m, name).then(() => ({ ok: true, text: `${name} stopped` })),
        );
      case 'restart':
        return act(
          `restarting ${name}…`,
          restartSession(m, name).then(() => ({
            ok: true,
            text: `${name} is restarting`,
          })),
        );
      case 'restart-all':
        restartAllSessions();
        return setNotice({
          tone: 'good',
          text: 'restarting every session, one at a time',
        });
    }
  };

  const open = (target: FleetItem) => {
    const { name } = target.row.session;
    if (target.external)
      return setNotice({ tone: 'bad', text: 'read-only: `a` adopts it first' });
    if (target.status.presence === 'archived')
      return setNotice({ tone: 'bad', text: `${name} is archived: out of service` });
    const native =
      hasNoComposer(target.row.session) && hasNativeRuntime(target.row.session);
    if (target.row.running && !hasPane && !native)
      return setNotice({ tone: 'bad', text: `${name} runs without a terminal to open` });
    // Its own screen shows a session without a terminal in every state, asleep included.
    if (target.row.running || native) return onIntent({ type: 'attach', name });
    opening.open(name, bringingUp(target), () => launcher.bringUp(m, name));
  };

  const wake = (target: FleetItem) => {
    const { name } = target.row.session;
    if (target.external || target.status.presence === 'archived') return;
    if (target.row.running)
      return setNotice({ tone: 'good', text: `${name} is already awake` });
    act(bringingUp(target), runCommand('start', name));
  };

  useKeys((input, key) => {
    if (input.includes('[<')) return; // mouse SGR — handled by useMouse
    const browse = (): void => setMode({ kind: 'browse' });
    switch (mode.kind) {
      case 'help':
        if (input === '?' || input === 'q' || key.escape || key.return) browse();
        return;
      case 'search': {
        if (key.escape) {
          setQuery('');
          return browse();
        }
        if (key.return) return browse();
        if (key.upArrow) return list.step(-1);
        if (key.downArrow) return list.step(1);
        const next = typed(query, input, key);
        if (next !== null) {
          setQuery(next);
          list.restart();
        }
        return;
      }
      case 'new': {
        if (key.escape) return browse();
        if (key.tab)
          return setMode({
            ...mode,
            agent: mode.agent === 'claude' ? 'codex' : 'claude',
          });
        if (key.return) {
          const name = mode.draft.trim() || defaultName;
          browse();
          return opening.open(name, `creating ${name}…`, () =>
            launcher.create(m, name, process.cwd(), mode.agent),
          );
        }
        const draft = typed(mode.draft, input, key);
        if (draft !== null) setMode({ ...mode, draft });
        return;
      }
      case 'message': {
        if (key.escape) return browse();
        if (key.return) {
          browse();
          if (mode.draft.trim() === '') return;
          return act(
            `sending to ${mode.name}…`,
            sendMessage(m, mode.name, mode.draft).then((sent) => ({
              ok: sent,
              text: sent ? `sent to ${mode.name}` : `${mode.name} has no live terminal`,
            })),
          );
        }
        const draft = typed(mode.draft, input, key);
        if (draft !== null) setMode({ ...mode, draft });
        return;
      }
      case 'confirm':
        if (input === 'y' || input === CONFIRM_KEY[mode.action] || key.return)
          perform(mode.action, mode.name);
        else if (input === 'n' || key.escape) browse();
        return;
      case 'adopt':
        if (key.escape || input === 'n' || input === 'q') browse();
        else if (input === 'f') ownership.choose('fork');
        else if (input === 't') ownership.choose('takeover');
        return;
    }

    // ── browsing ──
    if (key.upArrow || input === 'k')
      return inspecting ? conversation.scrollBy(-SCROLL_ROWS) : list.step(-1);
    if (key.downArrow || input === 'j')
      return inspecting ? conversation.scrollBy(SCROLL_ROWS) : list.step(1);
    if (key.pageUp)
      return inspecting ? conversation.scrollBy(-page) : list.move(-capacity);
    if (key.pageDown)
      return inspecting ? conversation.scrollBy(page) : list.move(capacity);
    if (key.home) return inspecting ? conversation.toStart() : list.select(0);
    if (key.end) return inspecting ? conversation.toEnd() : list.select(rows.length - 1);
    if (key.tab)
      return setFocus(
        focus === 'list' && layout.inspectorWidth !== null ? 'inspector' : 'list',
      );
    if (key.leftArrow) return inspecting ? setFocus('list') : list.collapse();
    if (key.rightArrow) {
      if (!inspecting && !list.expand() && layout.inspectorWidth !== null)
        setFocus('inspector');
      return;
    }
    if (key.escape) {
      if (opening.cancel()) return;
      if (zoomed) setZoomed(false);
      else if (inspecting) setFocus('list');
      else setQuery('');
      return;
    }
    if (key.return) {
      if (row?.kind === 'group') list.toggleFold();
      else if (item !== null) open(item);
      return;
    }
    const tab = /^[1-9]$/.test(input) ? GROUPINGS[Number(input) - 1] : undefined;
    if (tab !== undefined) return list.setGrouping(tab);

    const working = item?.status.active === true;
    const ask = (action: ConfirmAction, name: string): void =>
      setMode({ kind: 'confirm', action, name });
    // A search typed faster than it was read comes whole. Any other run of letters is no command.
    if (input.length > 1 && input.startsWith('/')) {
      setQuery(query + input.slice(1));
      list.restart();
    }
    switch (input[0] === '/' ? '/' : input) {
      case 'q':
        return exit();
      case '?':
        return setMode({ kind: 'help' });
      case '/':
        setZoomed(false);
        setFocus('list');
        return setMode({ kind: 'search' });
      case ' ':
        return list.toggleFold();
      case 'g':
        return list.nextGrouping();
      case 'h':
        return list.toggleArchived();
      // Turning the inventory off drops the external rows at once; a cursor parked on one falls
      // back to the same place in the list.
      case 'x':
        return setExternalOn((on) => !on);
      case 'f':
        return setZoomed(!zoomed);
      case 'i':
        if (zoomed) return setZoomed(false);
        if (!canSplit(cols)) return setZoomed(true);
        setFocus('list');
        return setInspector((on) => !on);
      case '[':
      case ']':
        if (layout.columns !== null && layout.inspectorWidth !== null)
          setListWidth(layout.tableWidth + (input === '[' ? -4 : 4));
        return;
      case 'n':
        return setMode({ kind: 'new', draft: '', agent: 'claude' });
      // One keystroke that bounces every session must never be unguarded.
      case 'R':
        return managed.length > 0 ? ask('restart-all', '') : undefined;
      case 'a':
        return item?.ext ? ownership.adopt(item.ext) : undefined;
    }
    if (item === null || session === null) return;
    const { name } = session;
    switch (input) {
      case 'w':
        return wake(item);
      case 'z':
        return act(`putting ${name} to sleep…`, runCommand('sleep', name));
      case 'p':
        return act(
          `${session.pinned === true ? 'unpinning' : 'pinning'} ${name}…`,
          runCommand(session.pinned === true ? 'unpin' : 'pin', name),
        );
      case 'm':
        if (canMessage) return setMode({ kind: 'message', name, draft: '' });
        return setNotice({
          tone: 'bad',
          text: item.row.running
            ? `${name} has no terminal to type into: enter opens it`
            : `${name} is not running: \`w\` wakes it`,
        });
      case 's':
        return working ? ask('stop', name) : perform('stop', name);
      case 'r':
        return working ? ask('restart', name) : perform('restart', name);
      case 'D':
        return ask('remove', name);
    }
  });

  return (
    <DashboardView
      cols={cols}
      height={height}
      host={m.rcPrefix}
      external={items.length - managed.length}
      list={list}
      query={query}
      capacity={capacity}
      layout={layout}
      pane={pane}
      load={{
        loaded,
        externalOn,
        externalScanning: scanning,
        externalFailed: scanFailed !== null,
      }}
      mode={mode}
      prompt={prompt}
      notice={notice}
      adopt={ownership.snapshot}
      canMessage={canMessage}
      inspecting={inspecting}
      dividerActive={dividerActive}
      conversation={conversation}
      noMessages={
        stored.reason ??
        (stored.history === null ? 'reading the conversation…' : 'no messages yet')
      }
      spin={spin}
    />
  );
}
