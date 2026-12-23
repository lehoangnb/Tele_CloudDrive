import { ApiError, notFound } from './errors.ts';
import { newId } from './util.ts';

interface Job {
  userId: string;
  work: Promise<unknown>;
  state: 'running' | 'done' | 'failed';
}

/**
 * Work on other machines can outlast what a proxy allows for one request. A request waits a while for its result and
 * otherwise gets a job id to keep asking with. The work itself never depends on anyone still waiting.
 */
export class Jobs {
  private jobs = new Map<string, Job>();
  private patience: number;
  constructor(patience = 15_000) {
    this.patience = patience;
  }

  get active() {
    return [...this.jobs.values()].some((j) => j.state === 'running');
  }

  /** With a `key`, asking again joins the work already under way (or done) instead of starting it twice. */
  run<T>(userId: string, start: () => Promise<T>, key?: string): Promise<T | { job: string }> {
    const id = key ?? newId();
    const known = this.jobs.get(id);
    if (!known || known.state === 'failed' || known.userId !== userId) {
      const job: Job = { userId, work: start(), state: 'running' };
      this.jobs.set(id, job);
      const settle = (state: Job['state']) => () => {
        job.state = state;
        // Kept for a while so that a client that lost its connection can still learn the result.
        setTimeout(() => this.jobs.get(id) === job && this.jobs.delete(id), 10 * 60_000).unref();
      };
      job.work.then(settle('done'), settle('failed'));
    }
    return this.wait(userId, id) as Promise<T | { job: string }>;
  }

  async wait(userId: string, id: string): Promise<unknown> {
    const job = this.jobs.get(id);
    if (!job || job.userId !== userId) throw notFound('job_lost');
    let timer: NodeJS.Timeout;
    const later = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ job: id }), this.patience);
    });
    return Promise.race([job.work, later]).finally(() => clearTimeout(timer));
  }

  requireIdle() {
    if (this.active) throw new ApiError(409, 'jobs_running');
  }

  async stop() {
    await Promise.allSettled([...this.jobs.values()].map((j) => j.work));
  }
}
