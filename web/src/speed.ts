/** Seconds the average covers: long enough to smooth over the pauses between chunks. */
const SPAN = 5;

/** Average transfer speed over the last few seconds. */
export class Speed {
  private moved = 0;
  private marks: { at: number; moved: number }[];

  constructor(at: number) {
    this.marks = [{ at, moved: 0 }];
  }

  add(bytes: number) {
    this.moved += bytes;
  }

  /** Bytes per second. Meant to be called about once a second. */
  tick(at: number): number {
    this.marks.push({ at, moved: this.moved });
    // Browsers slow timers down in background tabs, so go by the clock and always keep one earlier mark.
    while (this.marks.length > 2 && this.marks[1].at <= at - SPAN * 1000) this.marks.shift();
    const from = this.marks[0];
    return at > from.at ? ((this.moved - from.moved) * 1000) / (at - from.at) : 0;
  }
}
