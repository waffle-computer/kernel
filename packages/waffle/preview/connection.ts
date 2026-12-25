/** A connection between somebody outside and a server in the runtime. */
import type { ResponseSink } from "../browser/net/http1.js"

/** Raw duplex stream for upgraded preview connections, including WebSockets. */
export interface PreviewConnection {
  /**
   * The receipt settles, never with an error, when these bytes no longer wait for the server. Whoever goes on without it
   * can lose the connection, because only so much may wait. Whoever wraps a connection returns the receipt of that one.
   */
  write(bytes: Uint8Array): Promise<void>
  close(): void
}

export interface ConnectionSink {
  /** Completion releases receive credit; an omitted receipt means synchronous consumption. */
  data(bytes: Uint8Array): void | Promise<void>
  end(): void
  error(message: string): void
}

/** @public What the caller of a raw preview connection may add to it. */
export interface PreviewConnectOptions {
  /** Aborting it resets the connection, also one that is closed and still sends, and silences the sink. */
  readonly signal?: AbortSignal
}

/** Streams a preview response back to whoever asked (the service worker, a test). */
export type PreviewSink = ResponseSink

/** @public What the caller of a preview request may add to it. */
export interface PreviewRequestOptions {
  /** Ends this one request: aborting it closes the guest's connection and silences the sink. */
  readonly signal?: AbortSignal
  /** HTTP `Host` header authority (e.g., public preview origin host). Defaults to `localhost:${port}`. */
  readonly host?: string
}
