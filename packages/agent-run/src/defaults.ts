/** Every default of @rien7/agent/run, in one place (docs/defaults.md lists them). */
export const runDefaults = {
  /** `createRun` (`RunOptions`). */
  run: {
    /** A turn quiet this long is stopped as stalled. */
    watchdogMs: 15 * 60_000,
    /** New entries during a turn are told after this long, together. */
    noticeMs: 300,
    /** How long an abort may take before the session is replaced. */
    graceMs: 3_000,
    /** An idle tick for the engine (cold recycles) this often; 0: none. */
    tickMs: 10 * 60_000,
    /** Sends of a committed turn after restarts before giving up. */
    recoverAttempts: 2,
    /** A screen taking longer is aborted; what it decided by then counts. Longer than one judge call with its retries (`judgeDefaults.http.deadlineMs`). */
    screenTimeoutMs: 30_000,
    /** The verdict when the screen fails or times out (screened items are not addressed to the reader). */
    screenOnError: "skip",
    /** Screened-out entries shown at the next turn. */
    screenContext: 3,
    /** Streams with screened-out entries not yet told that are remembered; the oldest are forgotten, untold. */
    keepScreened: 500,
    /** Turn failures that say the runtime refused the turn as it would be opened: its streams are parked, not woken for again (`RunOptions.refusedFailures`). */
    refusedFailures: ["refused"],
  },
  /** `defaultWakePolicy` (`WakePolicy`, the run's `wake`). */
  wake: {
    /** A person burst ends after this long quiet after its newest item. */
    quietMs: 2_000,
    /** A person burst ends at most this long after its oldest waiting item. */
    maxWaitMs: 8_000,
    /** Most auto wakes in an hour. */
    autoPerHour: 6,
    /** Most turns a minute driven by other agents' messages: no ceiling (the kit's `agentPeers` sets one). */
    agentPerMinute: Number.POSITIVE_INFINITY,
    /** Wakes in a row with the reader's position unmoved before a stream is parked. */
    loopStrikes: 3,
    /** Most streams per turn. */
    focus: 3,
    /** How long `screen` items gather before they are screened together. */
    screenWindowMs: 30_000,
  },
  /** Chat mode (`RunOptions.chat`): the wake policy over `wake`, unless the run's `wake` says otherwise. */
  chat: {
    /** A chat burst ends after this long quiet. */
    quietMs: 300,
    /** A chat burst ends at most this long after its oldest waiting message. */
    maxWaitMs: 2_000,
  },
  /** `retryTransient`. */
  retryTransient: {
    /** Turn failures that pass, so the turn is resent. */
    failures: ["rate_limited", "overloaded", "provider", "runtime_exited"],
    /** The wait before each resend; the last repeats. */
    backoffMs: [30_000, 120_000],
    /** Most sends of one turn, the first included. */
    attempts: 3,
  },
  /** `resendOverflow`. */
  resendOverflow: {
    /** Turn failures that say the context was too large for the turn. */
    failures: ["input_too_large"],
    /** Most times one turn goes on in a new session. */
    times: 1,
  },
  /** `createCrew` (`CrewOptions`). */
  crew: {
    /** Workers running at once; the rest queue. */
    max: 3,
    /** Tool name prefix (`crewToolNames`). */
    prefix: "",
  },
  /** What goes with a brief or an instruction as written (`CrewOptions.quote`, `task_start` / `task_send` `from`). */
  quote: {
    /** Most entries; the newest are kept. */
    max: 10,
    /** Most characters of their text; the newest are kept, one too long alone is cut. */
    maxChars: 4_000,
  },
  /** `Crew.timeline`. */
  timeline: {
    /** Items per page. */
    limit: 50,
  },
  /** `taskClassify`. */
  taskClassify: {
    /** What of a task wakes the lead now (`TaskNews`): its worker's reports; `cancelled`: someone else stopped it. Not here: `asked` and `answered` (a question people were asked), `instruction` (someone else told the worker something). */
    on: ["question", "done", "failed", "cancelled"],
  },
} as const;
