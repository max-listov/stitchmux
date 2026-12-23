import { type Key, useInput } from 'ink';
import { useEffect, useRef, useState } from 'react';

type KeyHandler = (input: string, key: Key) => void;

/** Text and the Enter or Tab that ended it come in one read as one key of text. A line break inside
 *  is left alone: that is a paste, and it must not press Enter half way. */
function split(input: string, key: Key): Parameters<KeyHandler>[] {
  const last = input.at(-1);
  if (input.length < 2 || (last !== '\r' && last !== '\t')) return [[input, key]];
  return [
    [input.slice(0, -1), key],
    ['', { ...key, return: last === '\r', tab: last === '\t' }],
  ];
}

/**
 * Keys, one at a time: each is handled on the screen the one before it has left.
 *
 * They arrive faster than the screen is drawn, several in one read when it is slow. Handled all on
 * the last frame, a step down and an Enter would open the session the cursor had already left, and
 * all but the last letter of a word would be lost.
 */
export function useKeys(handle: KeyHandler): void {
  // The first is the one being handled; it leaves when its frame is drawn.
  const waiting = useRef<Parameters<KeyHandler>[]>([]);
  const [handled, setHandled] = useState(0);
  const next = (): void => {
    const [first] = waiting.current;
    if (first === undefined) return;
    handle(...first);
    setHandled((count) => count + 1);
  };
  useInput((...pressed) => {
    const idle = waiting.current.length === 0;
    waiting.current.push(...split(...pressed));
    if (idle) next();
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only a key that was handled brings the next one; `next` is this frame's.
  useEffect(() => {
    if (handled === 0) return;
    waiting.current.shift();
    next();
  }, [handled]);
}
