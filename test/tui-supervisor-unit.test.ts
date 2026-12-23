import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { externalResumingUuids } from '../src/agent/claude/writers.ts';
import { oomPlan } from '../src/runtime/oomPriority.ts';
import { isRunner } from '../src/runtime/procTable.ts';
import { classifyTuiProcessTree } from '../src/session/sleep/processTree.ts';
import {
  buildTuiPlanScript,
  isTuiSupervisorArgv,
  shellQuote,
  sweepStaleTuiPlans,
  TUI_SUPERVISOR_SCRIPT,
} from '../src/session/tuiWrapper.ts';

describe('POSIX TUI supervisor unit invariants', () => {
  test('buildTuiPlanScript keeps secrets in envp, skips unchanged/readonly vars, and uses safe POSIX forms', () => {
    expect(shellQuote("a'b $c `d`")).toBe("'a'\\''b $c `d`'");
    const script = buildTuiPlanScript({
      cwd: '/tmp/work dir',
      env: {
        PATH: '/usr/bin:/bin',
        UID: '501',
        EUID: '501',
        PPID: '123',
        SHELLOPTS: 'braceexpand',
        SECRET_TOKEN: "val'with $dollar",
      },
      inheritedEnv: {
        PATH: '/usr/bin:/bin',
        UID: '501',
        FOREIGN_DEAD_SOCK: '/tmp/dead.sock',
      },
      argv: ['/usr/bin/fake-agent', '--flag', "arg'1"],
      loadedStamp: 'stamp-1',
      needsSettle: true,
      agent: 'claude',
    });
    expect(script).toContain("STITCHMUX_LOADED_STAMP='stamp-1'");
    expect(script).toContain('STITCHMUX_NEEDS_SETTLE=1');
    expect(script).toContain("STITCHMUX_AGENT='claude'");
    expect(script).toContain("CDPATH= cd -- '/tmp/work dir' || return 127");
    expect(script).toContain("SECRET_TOKEN='val'\\''with $dollar'");
    expect(script).toContain(
      "/usr/bin/env -u 'FOREIGN_DEAD_SOCK' -- '/usr/bin/fake-agent'",
    );
    // Unchanged inherited env and shell-readonly variables must not be emitted in the prefix.
    expect(script).not.toContain("PATH='/usr/bin:/bin'");
    expect(script).not.toContain('UID=');
    expect(script).not.toContain('EUID=');
    expect(script).not.toContain('PPID=');
    expect(script).not.toContain('SHELLOPTS=');
    // Secret value sits in the POSIX assignment prefix (envp), NOT after `/usr/bin/env` (argv).
    const envIdx = script.indexOf('/usr/bin/env');
    const secIdx = script.indexOf("SECRET_TOKEN='val'\\''with $dollar'");
    expect(secIdx).toBeGreaterThan(-1);
    expect(secIdx).toBeLessThan(envIdx);
  });

  test('TUI_SUPERVISOR_SCRIPT avoids PID-reuse helper kills, does not trap INT, and interrupts backoff sleep', () => {
    expect(TUI_SUPERVISOR_SCRIPT).not.toContain('kill "$SETTLE_PID"');
    expect(TUI_SUPERVISOR_SCRIPT).not.toContain('kill "$CORRELATE_PID"');
    expect(TUI_SUPERVISOR_SCRIPT).toContain("trap 'cleanup; exit 0' TERM HUP");
    expect(TUI_SUPERVISOR_SCRIPT).not.toContain('TERM HUP INT');
    expect(TUI_SUPERVISOR_SCRIPT).toContain('sleep "$BACKOFF" &');
    expect(TUI_SUPERVISOR_SCRIPT).toContain('[ -n "$SCRIPT_DIR" ] || exit 1');
  });

  test('sweepStaleTuiPlans removes dead-PID plans and old orphans while preserving live-PID plans', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stitchmux-plan-sweep-'));
    try {
      const deadPlan = join(dir, 'plan.99999999.1.sh');
      const livePlan = join(dir, `plan.${process.pid}.1.sh`);
      const oldOrphan = join(dir, 'leftover.tmp');
      writeFileSync(deadPlan, 'SECRET=dead');
      writeFileSync(livePlan, 'SECRET=live');
      writeFileSync(oldOrphan, 'orphan');
      const oldDate = new Date(Date.now() - 10 * 60 * 1000);
      utimesSync(oldOrphan, oldDate, oldDate);

      const removed = sweepStaleTuiPlans(dir);
      expect(removed).toBe(2);
      expect(existsSync(deadPlan)).toBe(false);
      expect(existsSync(oldOrphan)).toBe(false);
      expect(existsSync(livePlan)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('isRunner, oomPlan, classifyTuiProcessTree (incl. _tui-settle tmux grandchildren & compiled binary), and writers recognize wrapper', () => {
    const argv = [
      '/bin/sh',
      '/tmp/state/tui-supervisor.sh',
      'agent-a',
      'bun',
      '--no-env-file',
      '/opt/stitchmux.js',
    ];
    expect(isTuiSupervisorArgv(argv)).toBe(true);
    expect(isRunner(argv)).toBe(true);
    expect(isRunner(['/bin/sh', '/tmp/other.sh', 'agent-a'])).toBe(false);

    // Linux OOM spine: daemon(100), tmux(200) -> sh tui-supervisor(210) -> claude(220) -> build(230)
    const plan = oomPlan(
      {
        rows: [
          { pid: 100, parent: 1 },
          { pid: 200, parent: 1 },
          { pid: 210, parent: 200 },
          { pid: 220, parent: 210 },
          { pid: 230, parent: 220 },
        ],
        runners: [210],
      },
      100,
    );
    expect(plan.spine.sort((a, b) => a - b)).toEqual([100, 200, 210, 220]);
    expect(plan.below).toEqual([230]);

    // Sleep process-tree classifier allows compiled `_tui-settle` AND its `tmux capture-pane` grandchild
    const tree = classifyTuiProcessTree({
      rows: [
        {
          pid: 210,
          ppid: 200,
          processGroup: 210,
          startTime: 't1',
          command:
            '/bin/sh /tmp/state/tui-supervisor.sh agent-a /usr/local/bin/stitchmux',
        },
        {
          pid: 220,
          ppid: 210,
          processGroup: 210,
          startTime: 't2',
          command: '/usr/local/bin/claude --resume 11111111-1111-4111-8111-111111111111',
        },
        {
          pid: 221,
          ppid: 210,
          processGroup: 210,
          startTime: 't3',
          command:
            '/usr/local/bin/stitchmux _tui-settle agent-a 210 %1 /tmp/settle.210.alive',
        },
        {
          pid: 222,
          ppid: 221,
          processGroup: 210,
          startTime: 't4',
          command: '/usr/bin/tmux capture-pane -t %1 -p',
        },
      ],
      panePid: 210,
      providerId: 'claude',
      providerBin: '/usr/local/bin/claude',
      mcpSpecs: [],
    });
    expect(tree.ok).toBe(true);
    expect(tree.agentPid).toBe(220);

    // externalResumingUuids ignores managed sessions under both absolute and relative tui-supervisor.sh
    const ext = externalResumingUuids([
      {
        pid: 210,
        ppid: 200,
        command: '/bin/sh tui-supervisor.sh agent-a /usr/local/bin/stitchmux',
      },
      {
        pid: 220,
        ppid: 210,
        command: '/usr/local/bin/claude --resume 11111111-1111-4111-8111-111111111111',
      },
      {
        pid: 300,
        ppid: 1,
        command: '/usr/local/bin/claude --resume 22222222-2222-4222-8222-222222222222',
      },
    ]);
    expect(ext.has('11111111-1111-4111-8111-111111111111')).toBe(false);
    expect(ext.has('22222222-2222-4222-8222-222222222222')).toBe(true);
  });
});
