import type { AgentKind } from '../types.ts';
import { VENDOR_MARKS, type VendorMark } from './vendor.ts';

/**
 * The program that holds a session, drawn as one cell by the same rules as the maker of its model.
 *
 * A harness made by a model's vendor carries that vendor's mark. The others have one of their own:
 * whose model they run is a different question, and `vendorMark` answers it.
 */
export const HARNESS_MARKS: Record<AgentKind, VendorMark> = {
  claude: VENDOR_MARKS.anthropic,
  codex: VENDOR_MARKS.openai,
  antigravity: { glyph: 'Λ', color: '#4285F4', label: 'Antigravity' },
  opencode: { glyph: '▣', color: 'ansi256(250)', label: 'OpenCode' },
  custom: { glyph: '▢', color: 'ansi256(244)', label: 'Custom' },
};
