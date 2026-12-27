/** Every default of @rien7/agent-telemetry, in one place (docs/defaults.md lists them). */
export const telemetryDefaults = {
  /** `createTelemetry` (`TelemetryOptions`). */
  telemetry: {
    /** What is kept besides facts: `none` (facts only), `masked` (masked inputs and one-line summaries), `full` (texts as blobs). */
    content: "none",
  },
  /** `kvSink` and `memorySink` (`KvSinkOptions`). */
  kv: {
    /** Traces kept; older ones are deleted. */
    keep: 200,
    /** Events kept per trace; later ones are counted as dropped. */
    maxEvents: 2000,
  },
  /** `otlpSink` (`OtlpSinkOptions`). */
  otlp: {
    /** `service.name` of the resource. */
    service: "agent",
    /** Spans per request. */
    batch: 128,
    /** Spans begun and not ended that are held; past it the oldest are let go. */
    openSpans: 10_000,
  },
} as const;
