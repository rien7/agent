/**
 * A time limit that can stand still: what a call waits for that is not its
 * own time (a person filling in a form, say) does not use it up.
 */

export interface CallClock {
  /** Stand still from now until what it returns is called. Several at once: until the last is. */
  pause(): () => void;
  /** Milliseconds left. */
  left(): number;
  /** Over: `end` is not called any more. */
  stop(): void;
}

/** Calls `end` once `ms` have gone by, not counting the time it stood still. */
export function callClock(ms: number, end: () => void): CallClock {
  let rest = ms;
  let since = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pauses = 0;
  let over = false;
  const run = () => {
    since = Date.now();
    timer = setTimeout(
      () => {
        over = true;
        end();
      },
      Math.max(0, rest),
    );
  };
  run();
  return {
    pause() {
      if (pauses++ === 0) {
        clearTimeout(timer);
        rest -= Date.now() - since;
      }
      let resumed = false;
      return () => {
        if (resumed) return;
        resumed = true;
        if (--pauses === 0 && !over) run();
      };
    },
    left: () => (pauses > 0 ? rest : rest - (Date.now() - since)),
    stop() {
      over = true;
      clearTimeout(timer);
    },
  };
}
