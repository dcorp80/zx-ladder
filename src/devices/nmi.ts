export const NMI_VECTOR = 0x0066;

export interface NmiTarget {
  onNmiPulse?(halted: boolean): void;
  onNmiVector(selected: boolean): void;
}

enum Phase {
  Idle,
  Waiting,
  Discard,
  Vector,
  Selected,
}

/** One owner from request through vector read. M1 selects the address,
 * MREQ + RD qualify it. WAIT, refresh and stack cycles leave it alone. */
export class NmiController {
  private phase = Phase.Idle;
  private owner?: NmiTarget;

  get pending() {
    return this.phase !== Phase.Idle;
  }
  get waiting() {
    return this.phase === Phase.Waiting;
  }
  get discarding() {
    return this.phase === Phase.Discard;
  }
  owns(target: NmiTarget) {
    return this.owner === target;
  }
  request(target: NmiTarget): boolean {
    if (this.pending) return false;
    this.owner = target;
    this.phase = Phase.Waiting;
    return true;
  }
  reset(): void {
    this.owner = undefined;
    this.phase = Phase.Idle;
  }
  cancel(target: NmiTarget): void {
    if (!this.owns(target)) return;
    // Removing a ROM cannot retract an NMI edge already sent to the CPU.
    this.owner = undefined;
    if (!this.discarding) this.phase = Phase.Idle;
  }
  pulse(halted: boolean): void {
    this.phase = Phase.Discard;
    this.owner?.onNmiPulse?.(halted);
  }
  discard(): void {
    this.phase = this.owner ? Phase.Vector : Phase.Idle;
  }
  /** M1 presents the address a half-cycle before MREQ and RD. */
  latchAddress(address: number | undefined): void {
    if (this.phase === Phase.Vector && address === NMI_VECTOR)
      this.phase = Phase.Selected;
  }
  /** Disarm on a hit or miss before the owner can change the ROM mapping. */
  consumeVector(): void {
    const owner = this.owner;
    const selected = this.phase === Phase.Selected;
    this.reset();
    owner?.onNmiVector(selected);
  }
}
