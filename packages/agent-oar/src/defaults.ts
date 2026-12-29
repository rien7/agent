/** Every default of @rien7/agent/oar, in one place (docs/defaults.md lists them). */
export const oarDefaults = {
  /** `oarAdapter` (`OarAdapterOptions`). */
  adapter: {
    /** The MCP server's name in sessions (runtimes prefix tools with it). */
    serverName: "agent",
  },
  /** `oarDriver` (`OarDriverOptions`). */
  driver: {
    /** After a turn that ended without a steer it was sent, how long the runtime has to begin a turn of its own for it before it counts as lost. */
    steerGraceMs: 1_000,
  },
  /** `surfaceFromOar` (`SurfaceFromOarInput`), and `prefer` of `oarHost` and `oarAdapter`. */
  surface: {
    /** Preferred opening option; the other is used when this one is refused. */
    prefer: "append",
  },
  /** `composeInput`. */
  composeInput: {
    /** Between the packed turn context and the user's text. */
    separator: "\n\n",
  },
} as const;
