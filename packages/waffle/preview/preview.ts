import type {
  ConnectionSink,
  PreviewConnection,
  PreviewConnectOptions,
  PreviewRequestOptions,
  PreviewSink,
} from "./connection.js"
import type { PreviewRequest } from "../browser/net/http1.js"
import type { PreviewHostOptions, PreviewHostRelay } from "./preview-host.js"

/** A server transport, independent of the guest engine or worker owning it. */
export interface PreviewServer {
  /** Aborting `options.signal` ends this request on the server's side as well as the sink's. */
  request(
    port: number,
    request: PreviewRequest,
    sink: PreviewSink,
    options?: PreviewRequestOptions,
  ): boolean
  /** Aborting `options.signal` drops what the server has not read yet, so whoever wraps a server passes the options on. */
  connect(
    port: number,
    sink: ConnectionSink,
    options: PreviewConnectOptions,
  ): PreviewConnection | null
}

export interface PreviewOptions {
  originForPort(port: number): string
}

/** Page-side registry mapping virtual ports to authenticated separate-origin preview host relays. */
export class PreviewRouter {
  private servers = new Map<number, PreviewServer>()
  private hosts = new Map<number, PreviewHostRelay>()
  private owner: string | undefined
  constructor(private options: PreviewOptions) {}

  url(port: number, path = "/"): string {
    const host = this.hosts.get(port)
    if (!host || host.closed) throw new Error(`No authenticated preview host for port ${port}`)
    const url = new URL(path, host.origin)
    if (!path.startsWith("/") || path.startsWith("//") || url.origin !== host.origin)
      throw new TypeError("Preview path must stay on its bound origin")
    return url.href
  }

  /** Grant a private host adapter access to this owner's one virtual server. */
  async bindHost(options: PreviewHostOptions): Promise<PreviewHostRelay> {
    const binding = { ...options, origin: this.options.originForPort(options.port) }
    const { createPreviewHostRelay } = await import("./preview-host.js")
    if (!this.servers.has(binding.port))
      throw new Error(`No preview server on port ${binding.port}`)
    this.owner ??= crypto.randomUUID()
    const host = createPreviewHostRelay(
      {
        request: (port, request, sink, options) =>
          this.servers.get(port)?.request(port, request, sink, options) ?? false,
        connect: (port, sink, options) =>
          this.servers.get(port)?.connect(port, sink, options) ?? null,
      },
      this.owner,
      {
        ...binding,
        originPort: (origin) =>
          Array.from(this.hosts).find(([, host]) => !host.closed && host.origin === origin)?.[0],
      },
    )
    for (const [port, other] of this.hosts) {
      if (port === binding.port || other.closed || other.origin !== host.origin) continue
      host.close()
      throw new Error("Preview origin is already bound to another virtual port")
    }
    const previous = this.hosts.get(binding.port)
    this.hosts.set(binding.port, host)
    try {
      previous?.close()
    } catch (error) {
      if (this.hosts.get(binding.port) === host) this.hosts.delete(binding.port)
      host.close()
      throw error
    }
    return host
  }

  /** Close every active host relay owned by this router while leaving server registrations intact. */
  close(): void {
    const errors: unknown[] = []
    for (const [port, host] of Array.from(this.hosts)) {
      this.hosts.delete(port)
      try {
        host.close()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, "PreviewRouter close failed")
  }

  serves(port: number): boolean {
    return this.servers.has(port)
  }
  register(port: number, server: PreviewServer): void {
    if (this.servers.get(port) === server) return
    const previous = this.hosts.get(port)
    this.hosts.delete(port)
    this.servers.set(port, server)
    previous?.close()
  }
  unregister(port: number, server: PreviewServer): void {
    if (this.servers.get(port) !== server) return
    this.servers.delete(port)
    const previous = this.hosts.get(port)
    this.hosts.delete(port)
    previous?.close()
  }
}
