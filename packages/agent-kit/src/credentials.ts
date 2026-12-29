/**
 * Where logins to servers are kept: a port. The host decides where that is
 * and whose they are (a store per person, say); the kit writes tokens
 * nowhere else. Agents with one store share its logins, and only those.
 */

/** A login to one server. Secrets, all of it: keep it as such. */
export interface ServerCredentials {
  /** The authorization server that gave them. They are sent to no other. */
  issuer: string;
  /** The client they were given to. */
  client: {
    id: string;
    secret?: string;
    /** How it identifies itself (`token_endpoint_auth_method`), if it was told. */
    method?: string;
  };
  /** What they are for (RFC 8707): the server, as its metadata names it. */
  resource: string;
  accessToken: string;
  refreshToken?: string;
  /** When the access token ends (epoch milliseconds), if it was said. */
  expiresAt?: number;
  /** The scopes granted, space-separated. */
  scope?: string;
}

/**
 * Logins by the server's canonical URL (`new URL(url).href`, without
 * fragment or user). JSON values, copies out; `put` replaces, and has
 * written once it resolves. `credentialsContract` (`/testkit`) is what every
 * store passes.
 *
 * The store object is the identity: give everyone who may use the same
 * logins the same object.
 */
export interface CredentialStore {
  get(url: string): Promise<ServerCredentials | undefined>;
  put(url: string, credentials: ServerCredentials): Promise<void>;
  delete(url: string): Promise<void>;
}

/** A store that ends with the process: for tests. */
export function memoryCredentials(): CredentialStore & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>();
  return {
    data,
    async get(url) {
      const v = data.get(url);
      return v === undefined ? undefined : JSON.parse(v);
    },
    async put(url, credentials) {
      data.set(url, JSON.stringify(credentials));
    },
    async delete(url) {
      data.delete(url);
    },
  };
}
