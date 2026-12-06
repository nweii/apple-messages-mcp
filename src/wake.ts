// ABOUTME: Detects Mac sleep with a one-minute timer that fires late, logs sleep/wake, runs the onWake hook
// (restart imsg, refresh allowlist), and supplies the post-wake note tools attach for ten minutes.

export interface SleepInterval {
  from: Date;
  to: Date;
}

export interface Wake {
  /** Note to append to tool results while within 10 minutes of a wake, else null. */
  note(now: Date): string | null;
  /** For /health/messages: the last detected sleep interval. */
  lastSleep(): SleepInterval | null;
  /** Records a timer tick; exported so tests can drive the clock without real timers. */
  tick(now: Date): void;
  stop(): void;
}

const NOTE_WINDOW_MS = 10 * 60 * 1000;

export function watchSleep(opts: {
  onWake: () => void | Promise<void>;
  tickMs?: number;
  slackMs?: number;
  now?: () => Date;
  /** false in tests, which call tick() directly. */
  startTimer?: boolean;
}): Wake {
  const tickMs = opts.tickMs ?? 60_000;
  const slackMs = opts.slackMs ?? 60_000;
  const clock = opts.now ?? (() => new Date());
  let lastTick = clock();
  let last: SleepInterval | null = null;

  function tick(now: Date): void {
    const gap = now.getTime() - lastTick.getTime();
    if (gap > tickMs + slackMs) {
      // The tick that should have run is the last moment the process was known to be awake.
      last = { from: new Date(lastTick.getTime() + tickMs), to: now };
      console.log(`[wake] slept from about ${last.from.toISOString()} until ${now.toISOString()}; restarting imsg`);
      Promise.resolve(opts.onWake()).catch((error: unknown) => console.error('[wake] onWake failed:', error));
    }
    lastTick = now;
  }

  const timer = opts.startTimer === false ? null : setInterval(() => tick(clock()), tickMs);
  timer?.unref?.();

  return {
    note(now) {
      if (!last || now.getTime() - last.to.getTime() > NOTE_WINDOW_MS) return null;
      return `This Mac woke from sleep at ${last.to.toISOString()}. Messages from while it slept may still be syncing.`;
    },
    lastSleep: () => last,
    tick,
    stop() {
      if (timer) clearInterval(timer);
    },
  };
}
