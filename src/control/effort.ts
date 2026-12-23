/**
 * Whether the catalog row offers the requested effort.
 *
 * Keyed on the field, not on a runtime: written as a `runtime === 'codex'` branch it let every
 * native Claude turn past, including a level on a model whose own row offers none. A row that lists
 * no efforts accepts no effort — that is what a model without the parameter reports.
 */
export function effortAccepted(
  row: { supportedReasoningEfforts?: readonly { reasoningEffort: string }[] | undefined },
  effort: string | undefined,
): boolean {
  if (effort === undefined) return true;
  return (
    row.supportedReasoningEfforts?.some((item) => item.reasoningEffort === effort) ===
    true
  );
}
