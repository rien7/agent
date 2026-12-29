/** Every default of @rien7/agent/data, in one place (docs/defaults.md lists them). */
export const dataDefaults = {
  /** When a subscription runs again after its tags change (`plan`). */
  subscription: {
    /** Run once changes have been quiet this long. */
    quietMs: 300,
    /** Run at the latest this long after the first change not yet run for, while changes keep coming. */
    maxWaitMs: 2_000,
  },
} as const;
