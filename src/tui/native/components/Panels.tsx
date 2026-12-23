import { Box } from 'ink';
import { memo } from 'react';
import type {
  PlanStepStatus,
  RuntimePlan,
  RuntimeSubagent,
} from '../../../runtime/projectionSchema.ts';
import { Txt } from '../../components/Txt.tsx';
import { clipWidth, fmtTokens, sanitize } from '../../format.ts';

const MAX_PLAN_STEPS_SHOWN = 4;
const MAX_SUBAGENTS_SHOWN = 3;

function stepGlyph(status: PlanStepStatus): {
  readonly glyph: string;
  readonly color: string;
} {
  switch (status) {
    case 'completed':
      return { glyph: '✓', color: 'green' };
    case 'in_progress':
      return { glyph: '▸', color: 'yellow' };
    case 'failed':
      return { glyph: '✗', color: 'red' };
    case 'skipped':
      return { glyph: '–', color: 'gray' };
    case 'pending':
      return { glyph: '·', color: 'gray' };
  }
}

function allocatePanelSlices(
  plan: RuntimePlan | null,
  subagents: readonly RuntimeSubagent[],
  showPlan: boolean,
  maxRows?: number,
): { readonly planSteps: number; readonly subagentRows: number } {
  const wantPlan = showPlan && plan !== null && plan.steps.length > 0;
  const wantSubs = subagents.length > 0;
  const desiredPlan = wantPlan ? Math.min(MAX_PLAN_STEPS_SHOWN, plan.steps.length) : 0;
  const desiredSubs = wantSubs ? Math.min(MAX_SUBAGENTS_SHOWN, subagents.length) : 0;
  if (maxRows === undefined) return { planSteps: desiredPlan, subagentRows: desiredSubs };

  let rem = Math.max(0, maxRows);
  let planSteps = 0;
  if (desiredPlan > 0 && rem >= 2) {
    // Reserve 2 rows for subagents if both sections exist and room permits.
    const reserveSubs = desiredSubs > 0 && rem >= 4 ? 2 : 0;
    planSteps = Math.min(desiredPlan, rem - reserveSubs - 1);
    rem -= planSteps + 1;
  }
  let subagentRows = 0;
  if (desiredSubs > 0 && rem >= 2) {
    subagentRows = Math.min(desiredSubs, rem - 1);
  }
  return { planSteps, subagentRows };
}

export function panelsRowCount(
  plan: RuntimePlan | null,
  subagents: readonly RuntimeSubagent[],
  showPlan: boolean,
  maxRows?: number,
): number {
  const { planSteps, subagentRows } = allocatePanelSlices(
    plan,
    subagents,
    showPlan,
    maxRows,
  );
  return (planSteps > 0 ? planSteps + 1 : 0) + (subagentRows > 0 ? subagentRows + 1 : 0);
}

interface PanelsProps {
  readonly plan: RuntimePlan | null;
  readonly subagents: readonly RuntimeSubagent[];
  readonly showPlan: boolean;
  readonly width: number;
  readonly spin: string;
  readonly maxRows?: number | undefined;
}

function PanelsImpl({ plan, subagents, showPlan, width, spin, maxRows }: PanelsProps) {
  const safeW = Math.max(20, width);
  const { planSteps, subagentRows } = allocatePanelSlices(
    plan,
    subagents,
    showPlan,
    maxRows,
  );
  const renderPlan = plan !== null && planSteps > 0;
  const renderSubagents = subagentRows > 0;
  if (!renderPlan && !renderSubagents) return null;

  const doneCount = renderPlan
    ? plan.steps.filter((s) => s.status === 'completed').length
    : 0;
  const visibleSteps = renderPlan ? plan.steps.slice(0, planSteps) : [];
  const hiddenSteps = renderPlan
    ? Math.max(0, plan.steps.length - visibleSteps.length)
    : 0;

  const visibleSubs = renderSubagents ? subagents.slice(0, subagentRows) : [];
  const hiddenSubs = Math.max(0, subagents.length - visibleSubs.length);

  return (
    <Box flexDirection='column' width={safeW}>
      {renderPlan && (
        <Box flexDirection='column' width={safeW}>
          <Txt bold color='cyan'>
            {clipWidth(
              `Plan ${doneCount}/${plan.steps.length}${hiddenSteps > 0 ? ` (+${hiddenSteps} more)` : ''}`,
              safeW,
            )}
          </Txt>
          {visibleSteps.map((step, i) => {
            const g = stepGlyph(step.status);
            return (
              <Box key={i} height={1} width={safeW}>
                <Txt
                  color={g.color}
                >{` ${step.status === 'in_progress' ? spin : g.glyph} `}</Txt>
                <Txt dim={step.status === 'completed' || step.status === 'skipped'}>
                  {clipWidth(sanitize(step.title), Math.max(8, safeW - 4))}
                </Txt>
              </Box>
            );
          })}
        </Box>
      )}
      {renderSubagents && (
        <Box flexDirection='column' width={safeW}>
          <Txt bold color='magenta'>
            {clipWidth(
              `Subagents (${subagents.length})${hiddenSubs > 0 ? ` (+${hiddenSubs} more)` : ''}`,
              safeW,
            )}
          </Txt>
          {visibleSubs.map((sub) => {
            const name =
              sub.role ?? sub.typeName ?? sub.agentName ?? sub.conversationId.slice(0, 8);
            const active = sub.state === 'working';
            const step =
              sub.activeStep?.summary ??
              sub.activeStep?.toolName ??
              sub.activeStep?.kind ??
              null;
            const ctx =
              sub.context != null
                ? ` ${fmtTokens(sub.context.usedTokens)}/${fmtTokens(sub.context.limitTokens)}`
                : '';
            const stateColor = active
              ? 'yellow'
              : sub.state === 'killed'
                ? 'red'
                : sub.state === 'idle'
                  ? 'green'
                  : 'gray';
            const line = `${sub.conversationId.slice(0, 8)} ${name} [${sub.state}]${ctx}${step ? ` · ${step}` : ''}`;
            return (
              <Box key={sub.conversationId} height={1} width={safeW}>
                <Txt color={stateColor}>{active ? ` ${spin} ` : ' · '}</Txt>
                <Txt dim={!active}>
                  {clipWidth(sanitize(line), Math.max(8, safeW - 4))}
                </Txt>
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
}

export const Panels = memo(PanelsImpl);
