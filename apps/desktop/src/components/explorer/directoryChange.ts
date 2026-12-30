/**
 * Directory-change handling (EXP-19, EXP-35). Every trigger (folder watch or
 * its polling fallback, window focus, visibility return, manual refresh) goes
 * through one coalescer, so bursts become a single revalidation/rescan with
 * bounded retry on failure. This is separate from opened-document change notices.
 */

export interface DirectoryChangeEvent {
  uri: string;
  /** 'event' comes from the folder watch, 'poll' from the timer that replaces it. */
  source: 'focus' | 'visibility' | 'reactivate' | 'manual' | 'event' | 'poll';
}

export class RefreshCoalescer {
  private running: Promise<void> | null = null;
  private nextTask: (() => Promise<void>) | null = null;

  /**
   * Runs `task`, merging calls that arrive while one is in flight into
   * at most one follow-up run (always executing the most recently requested
   * `task`). Failures retry up to `retries` times with a short delay; the
   * final failure propagates.
   */
  async run(task: () => Promise<void>, retries = 2, delayMs = 300): Promise<void> {
    if (this.running) {
      this.nextTask = task;
      return this.running;
    }
    const execute = async (fn: () => Promise<void>): Promise<void> => {
      let attempt = 0;
      for (;;) {
        try {
          await fn();
          break;
        } catch (error) {
          attempt += 1;
          if (attempt > retries) throw error;
          await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
        }
      }
      const followUp = this.nextTask;
      if (followUp) {
        this.nextTask = null;
        await execute(followUp);
      }
    };
    this.running = execute(task).finally(() => {
      this.running = null;
      this.nextTask = null;
    });
    return this.running;
  }

  get busy(): boolean {
    return this.running !== null;
  }
}
