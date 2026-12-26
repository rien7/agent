/** Every default of @rien7/agent-index, in one place (docs/defaults.md lists them). */
export const indexDefaults = {
  /** `createMemoryIndex`. */
  memory: {
    /** The index's id. */
    id: "memory",
  },
  /** `createSqliteIndex`. */
  sqlite: {
    /** The index's id. */
    id: "sqlite",
    /** `PRAGMA busy_timeout` (ms): wait this long for another process's write lock. */
    busyTimeoutMs: 5000,
  },
  /** `createPgIndex` (`PgIndexOptions`); its default id is `pg:<prefix>`. */
  pg: {
    /** Table name prefix, so several indexes can share one database. */
    prefix: "idx_",
  },
  /** `syncIndex`. */
  sync: {
    /** Documents loaded and upserted at a time. */
    batch: 100,
  },
} as const;
