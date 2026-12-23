/** Marks the stand-in modules of tests leave on `globalThis`: a module written to a file has no other way back. */
declare global {
  var __appliedFlagSettings: unknown[] | undefined;
  var __claudeSteerObserved: unknown;
  var __claudeSteerRelease: (() => void) | undefined;
  var __hangCount: number | undefined;
  var __hangEntered: (() => void) | undefined;
  var __lastPermissionDecision: unknown;
  var __mcpGate: unknown;
  var __onInitEntered: (() => void) | undefined;
  var __openedModel: unknown;
  var __probeCalls: { configDir: string | undefined }[] | undefined;
  var __probeClosed: number | undefined;
  var __usageCallCount: number | undefined;
  var __usageGate: unknown[] | undefined;
}

export {};
