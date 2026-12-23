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
  private queued = false;

  /**
   * Runs `task`, merging calls that arrive while one is in flight into
   * at most one follow-up run. Failures retry up to `retries` times
   * with a short delay; the final failure propagates.
   */
  async run(task: () => Promise<void>, retries = 2, delayMs = 300): Promise<void> {
    if (this.running) {
      this.queued = true;
      return this.running;
    }
    const execute = async (): Promise<void> => {
      let attempt = 0;
      for (;;) {
        try {
          await task();
          break;
        } catch (error) {
          attempt += 1;
          if (attempt > retries) throw error;
          await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
        }
      }
      if (this.queued) {
        this.queued = false;
        await execute();
      }
    };
    this.running = execute().finally(() => {
      this.running = null;
      this.queued = false;
    });
    return this.running;
  }

  get busy(): boolean {
    return this.running !== null;
  }
}
