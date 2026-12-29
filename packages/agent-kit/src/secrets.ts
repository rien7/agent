/**
 * Secrets the agents' parts need again after a restart. Where they are kept is
 * the host's: this is the port, and one way to have it over a store that is
 * not itself a place for secrets.
 */

/** A host's storage for secrets, JSON values by name. `undefined` deletes. */
export interface SecretStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export interface SealedSecretsOptions {
  /** Where the sealed values go: a `KeyValue`, say, a prefix of its own in it (`prefixKv`). */
  kv: {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<void>;
  };
  /**
   * AES keys of 16, 24 or 32 random bytes (not a password), or as `CryptoKey`.
   * The first seals, each of them opens: put a new one in front, and take the
   * old one out once all is written again. Keep them away from the store.
   */
  keys: readonly (Uint8Array | CryptoKey)[];
}

interface Sealed {
  /** The format. */
  sealed: 1;
  iv: string;
  data: string;
}
const isSealed = (v: unknown): v is Sealed => {
  const s = v as Partial<Sealed> | null | undefined;
  return (
    s?.sealed === 1 && typeof s.iv === "string" && typeof s.data === "string"
  );
};

const text = new TextEncoder();
const base64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const bytes = (s: string) => new Uint8Array(Buffer.from(s, "base64"));

/**
 * Secrets sealed (AES-GCM, a new random nonce each time) over a store, with
 * keys the host has. A value is bound to its name: under another it does not
 * open. One that does not open, or is not sealed, is an error, never a value.
 */
export function sealedSecrets(o: SealedSecretsOptions): SecretStore {
  if (o.keys.length === 0)
    throw new Error("sealedSecrets: it needs a key to seal with");
  const keys = o.keys.map((k) => {
    if (!(k instanceof Uint8Array)) return Promise.resolve(k);
    if (![16, 24, 32].includes(k.length))
      throw new Error(
        `sealedSecrets: a key has 16, 24 or 32 bytes, this one ${k.length}`,
      );
    return crypto.subtle.importKey("raw", new Uint8Array(k), "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
  });
  // Whoever uses one hears of it.
  for (const k of keys) k.catch(() => undefined);
  const how = (iv: Uint8Array<ArrayBuffer>, name: string) => ({
    name: "AES-GCM",
    iv,
    additionalData: text.encode(name),
  });
  return {
    async get(name) {
      const v = await o.kv.get(name);
      if (v === undefined) return undefined;
      if (!isSealed(v)) throw new Error(`the secret ${name} is not sealed`);
      for (const key of keys) {
        const open = await crypto.subtle
          .decrypt(how(bytes(v.iv), name), await key, bytes(v.data))
          .catch(() => null);
        if (open) return JSON.parse(new TextDecoder().decode(open));
      }
      throw new Error(`the secret ${name} does not open with the keys given`);
    },
    async set(name, value) {
      if (value === undefined) return o.kv.put(name, undefined);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt(
        how(iv, name),
        await (keys[0] as Promise<CryptoKey>),
        text.encode(JSON.stringify(value)),
      );
      const sealed: Sealed = {
        sealed: 1,
        iv: base64(iv),
        data: base64(new Uint8Array(data)),
      };
      await o.kv.put(name, sealed);
    },
  };
}
