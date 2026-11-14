/**
 * Conversation log shared by every speaker session of one agent (Phase 7.2).
 * Replaces mizan/ConversationContext for the cascade engine.
 */

export interface ConversationTurn {
  speakerId: string;
  sourceLang: string;
  source: string;
  target: string;
  at: number;
}

export class ConversationLog {
  private turns: ConversationTurn[] = [];

  constructor(
    private readonly maxTurns: number = 50,
    private readonly now: () => number = Date.now,
  ) {}

  add(turn: Omit<ConversationTurn, "at"> & { at?: number }): void {
    this.turns.push({ ...turn, at: turn.at ?? this.now() });
    if (this.turns.length > this.maxTurns) {
      this.turns.splice(0, this.turns.length - this.maxTurns);
    }
  }

  /** Last `n` turns no older than `maxAgeMs`, oldest first. */
  recent(n: number, maxAgeMs: number = Infinity): ConversationTurn[] {
    const cutoff = this.now() - maxAgeMs;
    return this.turns.filter((t) => t.at >= cutoff).slice(-Math.max(0, n));
  }

  clear(): void {
    this.turns = [];
  }

  get size(): number {
    return this.turns.length;
  }
}
