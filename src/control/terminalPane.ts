import { listAgentLiveness } from '../tmux/agentPane.ts';
import { tmuxArgv } from '../tmux/argv.ts';
import type { MachineConfig, ManagedPeer } from '../types.ts';
import { run } from '../util/spawn.ts';
import { refusals } from './schema/refusals.ts';
import { controlTarget } from './target.ts';

/** The pane of one interactive Claude session, for operations that read its screen and press keys. */
export class TerminalPane {
  private constructor(
    private m: MachineConfig,
    readonly id: string,
  ) {}

  static async of(m: MachineConfig, target: ManagedPeer): Promise<TerminalPane> {
    const session = controlTarget(m, target);
    if (session.agent !== 'claude' || (session.runtime && session.runtime !== 'tui'))
      throw refusals.errors.UNSUPPORTED({
        message: 'Terminal menus require an interactive Claude session',
      });
    const state = await listAgentLiveness(m);
    const pane = state.agentPanes.get(session.name);
    if (!pane || !state.live.has(session.name))
      throw refusals.errors.PRECONDITION_FAILED({
        message: 'The recorded agent pane is unavailable',
      });
    return new TerminalPane(m, pane);
  }

  private async command(...args: string[]) {
    const result = await run(tmuxArgv(this.m, ...args));
    if (result.code !== 0)
      throw refusals.errors.PRECONDITION_FAILED({
        message: 'The terminal operation failed',
      });
    return result.stdout;
  }
  capture(styled = false) {
    return this.command('capture-pane', '-t', this.id, '-p', ...(styled ? ['-e'] : []));
  }
  /** Changes when the pane is another process, though its id may be the same. */
  generation() {
    return this.command(
      'display-message',
      '-p',
      '-t',
      this.id,
      '#{pid}:#{pane_id}:#{pane_pid}:#{session_created}',
    );
  }
  /** Runs with the keyboard of a person held off, so that nothing lands between two of our keys. */
  async held<T>(work: () => Promise<T>): Promise<T> {
    await this.command('select-pane', '-d', '-t', this.id);
    try {
      return await work();
    } finally {
      await this.command('select-pane', '-e', '-t', this.id);
    }
  }
  /** Each key is enqueued together with closing the gate again. */
  press(...keys: string[]) {
    return this.command(
      ...['select-pane', '-e', '-t', this.id, ';'],
      ...['send-keys', '-t', this.id, ...keys, ';'],
      ...['select-pane', '-d', '-t', this.id],
    );
  }
}
