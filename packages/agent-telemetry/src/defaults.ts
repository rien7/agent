/** Every default of @rien7/agent/telemetry, in one place (docs/defaults.md lists them). */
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
    /** Events kept per trace; later spans and points are counted as dropped (the ends of spans kept are kept). */
    maxEvents: 2000,
    /** Events per stored key: a write stores only the keys it changed. */
    segment: 50,
  },
  /** `otlpSink` (`OtlpSinkOptions`), and `otlpExport` where it says so. */
  otlp: {
    /** `service.name` of the resource (`otlpExport` too). */
    service: "agent",
    /** Spans per request (`otlpExport` too). */
    batch: 128,
    /** Milliseconds a span waits for its batch at most; for `otlpExport`, from an event to the look at the store. */
    intervalMs: 5000,
    /** Spans begun and not ended that are held; past it the oldest are let go. */
    openSpans: 10_000,
  },
  /** `otlpExport` (`OtlpExportOptions`): what it does not share with `otlpSink`. */
  otlpExport: {
    /** Its cursor is kept under `otlp/<name>`. */
    name: "default",
    /** Milliseconds a request may take before it counts as failed. */
    timeoutMs: 30_000,
    /** Milliseconds before a failed request is sent again; doubled with each failure in a row. */
    retryMs: 1000,
    /** The longest wait between two tries, whatever the collector asks for. */
    retryMaxMs: 300_000,
  },
} as const;
