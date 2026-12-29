/**
 * What a person let run: a port. A plugin's stdio server is a command on this
 * machine; with a `TrustStore` it starts only once a person approved exactly
 * what it runs (`TrustSubject`), named by one hash. The host decides where
 * approvals are kept and whose they are.
 */

/** Who approved, and when (epoch milliseconds). */
export interface TrustRecord {
  by: string;
  at: number;
}

/**
 * Approvals by hash. A hash that is there is approved; `put` replaces, and
 * has written once it resolves. `trustContract` (`/testkit`) is what every
 * store passes.
 *
 * The store object is the identity: agents with the same object hear at once
 * of what is approved and revoked through one of them.
 */
export interface TrustStore {
  get(hash: string): Promise<TrustRecord | undefined>;
  put(hash: string, record: TrustRecord): Promise<void>;
  revoke(hash: string): Promise<void>;
}

/** A store that ends with the process: for tests. */
export function memoryTrust(): TrustStore & { data: Map<string, TrustRecord> } {
  const data = new Map<string, TrustRecord>();
  return {
    data,
    async get(hash) {
      const r = data.get(hash);
      return r && { ...r };
    },
    async put(hash, { by, at }) {
      data.set(hash, { by, at });
    },
    async revoke(hash) {
      data.delete(hash);
    },
  };
}

/** What a server would run, for a person to see before they approve it. */
export interface TrustSubject {
  /** Names all of it, and the environment's values: another when any of it changes. */
  hash: string;
  /** The program, as found (`PATH`); as written when it is not. */
  command: string;
  args: readonly string[];
  cwd: string;
  /** The names of what is set in its environment. The values are in the hash alone. */
  env: readonly string[];
  /** What the command and its arguments name inside the plugin's directory (paths relative to it), with a hash of its content. A directory is one entry, for all that is in it. */
  files: readonly { path: string; hash: string }[];
}

/**
 * Why nothing was approved or revoked.
 * - `not_found`: no such part, or one that runs nothing that needs it.
 * - `changed`: what would run is not what the person saw.
 * - `failed`: the files, or the store, could not be read or written.
 * - `host_only`: a plugin asked. Approving is a person's, through the host.
 */
export type TrustProblem = "not_found" | "changed" | "failed" | "host_only";

export class TrustError extends Error {
  constructor(
    readonly reason: TrustProblem,
    message: string,
  ) {
    super(message);
  }
}
