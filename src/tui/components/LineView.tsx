import { Text } from 'ink';
import { memo } from 'react';
import { type Line, type Segment, sameLine } from '../segments.ts';

const look = ({ color, bold, dim, italic }: Segment) => ({
  ...(color === undefined ? {} : { color }),
  ...(bold ? { bold: true } : {}),
  ...(dim ? { dimColor: true } : {}),
  ...(italic ? { italic: true } : {}),
});

/** One screen row. Compared by content: a poll that changed nothing redraws nothing. */
export const LineView = memo(
  function LineView({
    line,
    background,
  }: {
    line: Line;
    background?: string | undefined;
  }) {
    return (
      <Text
        wrap='truncate'
        {...(background === undefined ? {} : { backgroundColor: background })}
      >
        {line.length === 0
          ? ' '
          : line.map((part, index) => (
              <Text key={index} {...look(part)}>
                {part.text}
              </Text>
            ))}
      </Text>
    );
  },
  (a, b) => a.background === b.background && sameLine(a.line, b.line),
);
