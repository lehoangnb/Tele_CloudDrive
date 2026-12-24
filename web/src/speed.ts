/** Seconds the average covers: long enough to smooth over the pauses between chunks. */
const SPAN = 5;
/** The time left follows a longer average, so that it does not jump about with every pause. */
const PACE_SPAN = 20;
/** The first moments say little about the rest. */
const PACE_AFTER = 3;

/** Average transfer speed over the last few seconds. */
export class Speed {
  private moved = 0;
  private marks: { at: number; moved: number }[];
  private start: number;
  private pace = 0;

  constructor(at: number) {
    this.start = at;
    this.marks = [{ at, moved: 0 }];
  }

  add(bytes: number) {
    this.moved += bytes;
  }

  /** Bytes per second. Meant to be called about once a second. */
  tick(at: number): number {
    this.marks.push({ at, moved: this.moved });
    // Browsers slow timers down in background tabs, so go by the clock and always keep one earlier mark.
    while (this.marks.length > 2 && this.marks[1].at <= at - PACE_SPAN * 1000) this.marks.shift();
    this.pace = at >= this.start + PACE_AFTER * 1000 ? this.over(PACE_SPAN, at) : 0;
    return this.over(SPAN, at);
  }

  /** Seconds needed for this many more bytes, as of the last tick. Undefined while there is nothing to go by. */
  left(bytes: number): number | undefined {
    return bytes > 0 && this.pace > 0 ? bytes / this.pace : undefined;
  }

  private over(span: number, at: number): number {
    let from = this.marks[0];
    for (const m of this.marks) if (m.at <= at - span * 1000) from = m;
    return at > from.at ? ((this.moved - from.moved) * 1000) / (at - from.at) : 0;
  }
}

type Part = [amount: number, unit: 'second' | 'minute' | 'hour' | 'day'];

/** Rounds a time up to what an estimate can honestly claim: 35 seconds, 4 minutes, 2 hours 10 minutes. */
export function roughly(seconds: number): Part[] {
  if (seconds <= 55) return [[Math.max(5, Math.ceil(seconds / 5) * 5), 'second']];
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return [[minutes, 'minute']];
  if (minutes <= 10 * 60) {
    const fives = Math.ceil(minutes / 5) * 5;
    const rest = fives % 60;
    return rest ? [[Math.floor(fives / 60), 'hour'], [rest, 'minute']] : [[fives / 60, 'hour']];
  }
  const hours = Math.ceil(minutes / 60);
  return hours < 48 ? [[hours, 'hour']] : [[Math.ceil(hours / 24), 'day']];
}
