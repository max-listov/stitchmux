import { parseContext } from '../../context/fill.ts';
import { stripAnsi, typedText } from '../../util/ansi.ts';
import type { ChatPaneInspection, PaneScan } from '../index.ts';

const WORKING_RE = /\bWorking\b[^\n]*(?:esc to interrupt|\d+s)/i;
const WORKED_RE = /\bWorked for\b/i;
const FOOTER_RE = /^\s*gpt-[^\n]+\s+·\s+.+$/im;
const DRAFT_FOOTER_RE = /^\s*tab to queue message(?:\s+\d+% context left)?\s*$/m;
const CONTEXT_RE = /[\d.]+[kKMG]\/[\d.]+[kKMG] +\d+%|\d+%\s*context/i;
const MENU_CONFIRM_RE =
  /Press enter to (?:continue|confirm)|Press enter to confirm or esc to go back/i;
const MENU_OPTION_RE = /^\s*(?:[›»]\s*)?\d+\.\s+\S/m;
// biome-ignore lint/suspicious/noControlCharactersInRegex: The native composer marker can follow ANSI SGR bytes.
const COMPOSER_PROMPT_RE = /^(?:\s|\u001b\[[0-9;]*m)*([›»])/;
const COMPOSER_RULE_RE = /^─{3,}$/;

function isComposerFooterLine(line: string): boolean {
  const plain = stripAnsi(line);
  return FOOTER_RE.test(plain) || DRAFT_FOOTER_RE.test(plain);
}

function menuTitle(plain: string): string | null {
  const tail = plain.split('\n').slice(-40).join('\n');
  if (!MENU_CONFIRM_RE.test(tail) || !MENU_OPTION_RE.test(tail)) return null;
  const rawLines = tail.split('\n');
  let confirmAt = -1;
  let newerChromeAt = -1;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i] ?? '';
    if (MENU_CONFIRM_RE.test(line)) confirmAt = i;
    if (/^\s*[›»]/.test(line) || FOOTER_RE.test(line)) newerChromeAt = i;
  }
  if (newerChromeAt > confirmAt) return null;
  const lines = rawLines.map((line) => line.trim()).filter((line) => line !== '');
  return (
    lines.find((line) =>
      /^(?:Do you |Hooks need review|Would you |Allow |Approve )/i.test(line),
    ) ?? 'Codex selection prompt'
  );
}

function composerLine(styled: string): string | null {
  const lines = styled.split('\n');
  const start = Math.max(0, lines.length - 40);
  // Locate the bottom-most footer line as a lower bound so stray prompt glyphs below the footer
  // never masquerade as the live composer, then slice from the matched composer down to the FIRST
  // footer line beneath it (so a model line above `tab to queue message` is never read as draft).
  let scanFrom = lines.length - 1;
  for (let i = lines.length - 1; i >= start; i--) {
    const line = lines[i];
    if (line !== undefined && isComposerFooterLine(line)) {
      scanFrom = i - 1;
      break;
    }
  }
  for (let i = scanFrom; i >= start; i--) {
    const line = lines[i];
    if (line !== undefined && COMPOSER_PROMPT_RE.test(line)) {
      const tail = lines.slice(i);
      const footer = tail.findIndex(
        (text, index) => index > 0 && isComposerFooterLine(text),
      );
      const body = tail.slice(0, footer < 0 ? undefined : footer);
      // Trim trailing blank lines and at most ONE bottom composer border rule (`────...`) drawn by
      // Codex 0.174.0+ between the composer and the footer, keeping index 0 (the marker line) intact.
      while (body.length > 1 && stripAnsi(body[body.length - 1] ?? '').trim() === '')
        body.pop();
      if (
        body.length > 1 &&
        COMPOSER_RULE_RE.test(stripAnsi(body[body.length - 1] ?? ''))
      ) {
        body.pop();
        while (body.length > 1 && stripAnsi(body[body.length - 1] ?? '').trim() === '')
          body.pop();
      }
      return body.join('\n');
    }
  }
  return null;
}

function composerOccupied(line: string | null): boolean {
  if (line === null) return false;
  const match = COMPOSER_PROMPT_RE.exec(line);
  if (match === null) return false;
  const after = line.slice(match[0].length);
  // Codex, like Claude, may dim only the proposed completion after real typed bytes. Dropping the
  // whole line when ANY dim SGR exists turns `typed<dim completion>` into an empty composer.
  return typedText(after) !== '';
}

function liveWorking(plain: string): boolean {
  const lines = plain.split('\n').slice(-40);
  let workingAt = -1;
  let workedAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (WORKING_RE.test(line)) workingAt = i;
    if (WORKED_RE.test(line)) workedAt = i;
  }
  return workingAt > workedAt;
}

/** One classifier owns every Codex pane decision. Delivery is allowed only on the complete idle
 * composer and model footer; every incomplete or unfamiliar frame fails closed. */
export function inspectChatPane(styledPaneText: string): ChatPaneInspection {
  return inspectInput(styledPaneText, true);
}

/** Native turn state is already authoritative. Only menus, typed bytes and known composer chrome
 * are read from its client; a client-side background spinner is not a provider turn. */
/**
 * A pane drawn in a shape this version does not recognise. Unlike a menu or a typing human, waiting
 * does not clear it: the Codex TUI changed (0.76.1 was a footer that started printing its model in
 * capitals), and only a stitchmux that knows the new shape delivers again.
 */
export const UNKNOWN_CODEX_PANE =
  'the Codex pane is drawn in an unknown shape — delivery is held until a proven idle composer appears';

export function inspectNativeCodexInput(styledPaneText: string): ChatPaneInspection {
  return inspectInput(styledPaneText, false);
}

function inspectInput(
  styledPaneText: string,
  inspectActivity: boolean,
): ChatPaneInspection {
  const plain = stripAnsi(styledPaneText);
  const prompt = menuTitle(plain);
  if (prompt !== null)
    return {
      state: 'menu',
      reason: `recipient is at a selection menu (${prompt}) — injecting would choose for it`,
    };
  const composer = composerLine(styledPaneText);
  if (inspectActivity && liveWorking(plain)) {
    return composerOccupied(composer)
      ? {
          state: 'queued-input',
          reason:
            'the recipient is working with queued input already in its composer — delivery waits rather than merging with it',
        }
      : {
          state: 'working',
          reason:
            'the recipient is working right now — Codex delivery waits for its idle composer',
        };
  }
  if (plain.trim() === '')
    return {
      state: 'not-drawn',
      reason: "the recipient's UI has not painted yet (starting or resuming)",
    };

  if (
    composerOccupied(composer) &&
    (FOOTER_RE.test(plain) || DRAFT_FOOTER_RE.test(plain))
  ) {
    return {
      state: 'input-busy',
      reason:
        'that Codex pane has unsent text in its composer — delivery waits rather than appending to it',
    };
  }
  if (composer === null || !FOOTER_RE.test(plain)) {
    return { state: 'unknown', reason: UNKNOWN_CODEX_PANE };
  }
  return { state: 'deliverable', reason: 'ready' };
}

export function scanPane(paneText: string): PaneScan {
  const plain = stripAnsi(paneText);
  const tail = plain.split('\n').slice(-40).join('\n');
  const contextLabel = tail.match(CONTEXT_RE)?.[0] ?? null;
  const prompt = menuTitle(plain);
  const inspection = inspectChatPane(paneText);
  const context = parseContext(contextLabel);
  return {
    ready:
      prompt !== null ||
      inspection.state === 'deliverable' ||
      inspection.state === 'input-busy' ||
      inspection.state === 'working',
    state:
      inspection.state === 'working' || inspection.state === 'queued-input'
        ? 'working'
        : inspection.state === 'deliverable' || inspection.state === 'input-busy'
          ? 'idle'
          : 'indeterminate',
    atPrompt: prompt,
    contextLabel: contextLabel ?? '-',
    context,
  };
}
