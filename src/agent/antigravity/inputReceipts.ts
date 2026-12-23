import {
  inputTurnId,
  type RuntimeInput,
  readRuntimeInput,
  writeRuntimeInput,
} from '../../runtime/input.ts';
import type { MachineConfig, Session } from '../../types.ts';

/**
 * The ACP stream can settle a turn while startTurn/steerTurn is still returning.
 * Serialize both writers, re-reading the slot after the preceding rename. A terminal
 * receipt wins in either order and a late delta cannot rewrite a subsequent input.
 */
export class AntigravityInputReceipts {
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly machine: MachineConfig,
    private readonly session: Session,
  ) {}

  record(
    turnId: string,
    outcome?: RuntimeInput['terminal'] | 'uncertain',
  ): Promise<void> {
    this.pending = this.pending.then(async () => {
      const input = readRuntimeInput(this.machine, this.session);
      if (
        !input ||
        (input.phase !== 'dispatching' && input.phase !== 'accepted') ||
        inputTurnId(input) !== turnId ||
        input.terminal !== undefined
      )
        return;
      if (outcome === 'uncertain') {
        if (input.phase === 'dispatching') {
          await writeRuntimeInput(this.machine, this.session, {
            ...input,
            phase: 'uncertain',
          });
        }
        return;
      }
      if (input.phase === 'accepted' && outcome === undefined) return;
      await writeRuntimeInput(this.machine, this.session, {
        ...input,
        phase: 'accepted',
        turnId,
        ...(outcome === undefined ? {} : { terminal: outcome }),
      });
    });
    return this.pending;
  }

  flush(): Promise<void> {
    return this.pending;
  }
}
