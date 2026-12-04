import { Box } from 'ink';
import { memo } from 'react';
import { Markdown } from '../../components/Markdown.tsx';
import { Txt } from '../../components/Txt.tsx';
import { clipWidth } from '../../format.ts';
import type { VisualLine } from '../timeline.ts';

export interface TimelineItemProps {
  readonly line: VisualLine;
  readonly width: number;
  readonly spin: string;
}

function TimelineItemImpl({ line, width, spin }: TimelineItemProps) {
  const safeW = Math.max(12, width);

  if (line.kind === 'spacer') {
    return (
      <Box height={1}>
        <Txt> </Txt>
      </Box>
    );
  }

  if (line.kind === 'user-header') {
    return (
      <Box height={1} width={safeW}>
        <Txt color={line.color} bold>
          {`▸ ${clipWidth(line.text, Math.max(4, safeW - 2))}`}
        </Txt>
      </Box>
    );
  }

  if (line.kind === 'user-body') {
    return (
      <Box height={1} width={safeW}>
        <Txt color={line.color}>{'│ '}</Txt>
        <Markdown text={line.text} baseDim={false} maxWidth={Math.max(4, safeW - 2)} />
      </Box>
    );
  }

  if (line.kind === 'assistant-body') {
    const suffix = line.streaming ? ` ${spin}` : '';
    const maxW = Math.max(4, safeW - 2 - (suffix.length > 0 ? 2 : 0));
    return (
      <Box height={1} width={safeW}>
        <Txt color="cyan">{'▌ '}</Txt>
        <Markdown text={line.text} baseDim={false} maxWidth={maxW} />
        {suffix.length > 0 && <Txt color="yellow">{suffix}</Txt>}
      </Box>
    );
  }

  if (line.kind === 'tool-header') {
    const text = line.streaming ? line.text.replace(/^⋯/, spin) : line.text;
    return (
      <Box height={1} width={safeW}>
        <Txt color={line.color} bold>
          {clipWidth(text, safeW)}
        </Txt>
      </Box>
    );
  }

  if (line.kind === 'reasoning-header') {
    const prefix = line.streaming ? `${spin} ` : '';
    return (
      <Box height={1} width={safeW}>
        <Txt dim italic>
          {clipWidth(`${prefix}${line.text}`, safeW)}
        </Txt>
      </Box>
    );
  }

  return (
    <Box height={1} width={safeW}>
      <Txt color={line.color} dim={line.dim} bold={line.bold} italic={line.italic}>
        {clipWidth(line.text, safeW)}
      </Txt>
    </Box>
  );
}

/**
 * Memoized single-row visual line. Compares `spin` ONLY for actively streaming lines so
 * historical rows never re-render or re-parse markdown during spinner ticks.
 */
export const TimelineItem = memo(
  TimelineItemImpl,
  (prev, next) =>
    prev.line === next.line &&
    prev.width === next.width &&
    (prev.line.streaming === true ? prev.spin === next.spin : true),
);
