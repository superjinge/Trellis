export interface ActiveTurn {
  inputSeq: number;
  turnId: string;
  generation: number;
}

const MAX_ABORTED_TURN_IDS = 64;

export type TurnOutcome = "done" | "error" | "aborted";

export interface TurnTrackerHooks {
  /** Called when the tracker transitions from idle to mid-turn. */
  onIdleExit?: () => void;
  /** Called when the tracker transitions back to idle. */
  onIdleEnter?: () => void;
}

/**
 * Host-local turn tracker for one supervisor process.
 *
 * The durable SOT is events.jsonl. This object only remembers the input
 * message seq long enough for the inbox watcher and stdout pump to emit
 * matching `turn_started` / `turn_finished` events.
 *
 * Optional hooks fire on the idle ↔ mid-turn transition so the
 * supervisor idle-timer (OOM guard) can pause / reset without each
 * inbox or stdout call site having to know about it.
 */
export class TurnTracker {
  #turns: ActiveTurn[] = [];
  #generation = 0;
  #abortedTurnIds = new Set<string>();
  #hooks: TurnTrackerHooks;

  constructor(hooks: TurnTrackerHooks = {}) {
    this.#hooks = hooks;
  }

  begin(inputSeq: number): ActiveTurn {
    const wasIdle = this.#turns.length === 0;
    this.#generation += 1;
    const turn: ActiveTurn = {
      inputSeq,
      turnId: `msg:${inputSeq}`,
      generation: this.#generation,
    };
    this.#turns.push(turn);
    if (wasIdle) this.#hooks.onIdleExit?.();
    return turn;
  }

  finish(match?: {
    turnId?: string;
    generation?: number;
  }): ActiveTurn | undefined {
    const top = this.#turns.at(-1);
    if (!top) return undefined;
    if (
      match?.turnId !== undefined &&
      (this.#abortedTurnIds.has(match.turnId) || match.turnId !== top.turnId)
    ) {
      return undefined;
    }
    if (
      match?.generation !== undefined &&
      match.generation !== top.generation
    ) {
      return undefined;
    }
    const turn = this.#turns.pop();
    if (turn && this.#turns.length === 0) this.#hooks.onIdleEnter?.();
    return turn;
  }

  abortCurrent(): ActiveTurn | undefined {
    const turn = this.#turns.pop();
    if (!turn) return undefined;
    if (this.#abortedTurnIds.has(turn.turnId)) {
      this.#abortedTurnIds.delete(turn.turnId);
    }
    this.#abortedTurnIds.add(turn.turnId);
    while (this.#abortedTurnIds.size > MAX_ABORTED_TURN_IDS) {
      const oldest = this.#abortedTurnIds.values().next().value;
      if (oldest === undefined) break;
      this.#abortedTurnIds.delete(oldest);
    }
    if (this.#turns.length === 0) this.#hooks.onIdleEnter?.();
    return turn;
  }

  isAbortedTurn(turnId: string): boolean {
    return this.#abortedTurnIds.has(turnId);
  }

  current(): ActiveTurn | undefined {
    return this.#turns.at(-1);
  }
}
