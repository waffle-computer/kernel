/** Names of other computers, servers of programs, and sockets that end in the page. */
import type { PreviewRequest } from "../../../browser/net/http1.ts"
import type { IpFamily } from "../../../browser/net/net-constants.ts"
import type { NetworkEgress } from "../../../browser/net/outbound.ts"
import type {
  ConnectionSink,
  PreviewConnection,
  PreviewConnectOptions,
  PreviewRequestOptions,
  PreviewSink,
} from "../../../preview/connection.ts"

export interface RuntimeNetwork {
  /** Bind an exclusive Unix stream listener inside a retained directory. */
  listenLocal(options: LocalBind): Promise<RuntimeLocalListener>
  readonly runtimeId: string
  /**
   * Resolve `hostname` as a guest's `getaddrinfo` does: an IP literal, the runtime root's
   * `/etc/hosts`, then DNS through the kernel forwarder under `options.egress`.
   */
  lookup(
    hostname: string,
    options?: RuntimeNetworkLookupOptions,
  ): Promise<RuntimeNetworkLookupResult[]>
  getListenerSnapshot(): readonly RuntimeNetworkListener[]
  subscribeListeners(callback: () => void): () => void
  resolveListener(handle: RuntimeNetworkListenerHandle): RuntimeNetworkListenerRoute | undefined
}

type RuntimeNetworkLookupFamily = 0 | 4 | 6

/** What a lookup asks for. Only these cross a guest worker's request channel. */
export interface NetLookupOptions {
  readonly family?: RuntimeNetworkLookupFamily
  /** getaddrinfo(3) `ai_flags` bits, with musl's values. */
  readonly hints?: number
}

export interface RuntimeNetworkLookupOptions extends NetLookupOptions {
  /** Whose `resolve` answers the DNS queries. Without one, DNS answers `SERVFAIL`. */
  readonly egress?: NetworkEgress
  /** Aborting it rejects the lookup with its reason and drops its pending DNS queries. */
  readonly signal?: AbortSignal
}

export interface RuntimeNetworkLookupResult {
  address: string
  family: 4 | 6
  /** The IPv6 zone index a scoped literal names (`fe80::1%2` gives 2); absent when 0. */
  scopeId?: number
}

/** The getaddrinfo(3) failures a lookup reports, by musl's `EAI_*` names. */
export const LookupErrorCode = {
  NoName: "EAI_NONAME",
  NoData: "EAI_NODATA",
  Again: "EAI_AGAIN",
  Fail: "EAI_FAIL",
  BadFlags: "EAI_BADFLAGS",
  System: "EAI_SYSTEM",
} as const

export type RuntimeNetworkLookupErrorCode = (typeof LookupErrorCode)[keyof typeof LookupErrorCode]

export class RuntimeNetworkLookupError extends Error {
  readonly code: RuntimeNetworkLookupErrorCode
  readonly syscall = "getaddrinfo"
  readonly hostname: string

  constructor(code: RuntimeNetworkLookupErrorCode, hostname: string, message: string) {
    super(message)
    this.name = "RuntimeNetworkLookupError"
    this.code = code
    this.hostname = hostname
  }
}

export type RuntimeNetworkListenerOwner =
  | { readonly kind: "manual" }
  | {
      readonly kind: "process"
      readonly pid: number
      readonly job: number
      /** The owner's process-tree label, when it has one. */
      readonly cgroup?: string
    }

/** Identifies one binding, including when its runtime, process and port are reused. */
export interface RuntimeNetworkListenerHandle {
  readonly runtimeId: string
  readonly port: number
  readonly generation: number
}

export interface RuntimeNetworkListener {
  readonly route: RuntimeNetworkListenerHandle
  readonly owner: RuntimeNetworkListenerOwner
  readonly address: string
  readonly family: IpFamily
}

/** Owner-side route to exactly one binding. Stale routes return false or null. */
export interface RuntimeNetworkListenerRoute {
  request(req: PreviewRequest, sink: PreviewSink, options?: PreviewRequestOptions): boolean
  connect(sink: ConnectionSink, options?: PreviewConnectOptions): PreviewConnection | null
}

export interface PeerCredentials {
  readonly pid: number
  readonly uid: number
  readonly gid: number
}

export interface LocalBind {
  readonly directory: number
  readonly name: string
  readonly credentials: PeerCredentials
}

export interface TransferPipe {
  readonly read: string
  readonly write: string
}

export interface ReceivedTransfer {
  readonly handles: readonly {
    readonly id: string
    readonly readable: boolean
    readonly pipe: boolean
  }[]
}

/** What a service asks for over the port of its listener, and what it hears. */
export const LocalOp = {
  Send: "send",
  Receive: "receive",
  Close: "close",
  Read: "read",
  Release: "release",
  RetainFile: "retainReadFileHandle",
  CloseFile: "closeReadFileHandle",
  CreatePipe: "createPipe",
  ReadPipe: "readPipe",
  WritePipe: "writePipe",
  CancelPipe: "cancelPipe",
  Accepted: "accepted",
  Reply: "reply",
} as const

type Send = {
  readonly op: typeof LocalOp.Send
  readonly client: number
  readonly data: Uint8Array
  readonly handles?: readonly string[]
}

type Receive = {
  readonly op: typeof LocalOp.Receive
  readonly client: number
  readonly length: number
  readonly capacity: number
}

export type LocalSocketRequest = { readonly id: number } & (
  | { readonly op: typeof LocalOp.RetainFile; readonly handle: string }
  | { readonly op: typeof LocalOp.CloseFile; readonly file: number }
  | { readonly op: typeof LocalOp.CreatePipe }
  | { readonly op: typeof LocalOp.ReadPipe; readonly handle: string; readonly maxBytes: number }
  | { readonly op: typeof LocalOp.WritePipe; readonly handle: string; readonly data: Uint8Array }
  | { readonly op: typeof LocalOp.CancelPipe; readonly request: number }
  | Send
  | Receive
  | { readonly op: typeof LocalOp.Close; readonly client: number }
  | {
      readonly op: typeof LocalOp.Read
      readonly handle: string
      readonly offset: bigint
      readonly length: number
    }
  | { readonly op: typeof LocalOp.Release; readonly handle: string }
)

export type LocalSocketEvent =
  | {
      readonly op: typeof LocalOp.Accepted
      readonly client: number
      readonly credentials: PeerCredentials
      /**
       * The connecting image's generation at connect time, as `DisplayGpuClient.generation`
       * reports it. Absent for a fork child before exec.
       */
      readonly generation?: number
      /** Whether that image held an unrevoked graphics session grant at connect time. */
      readonly graphicsEligible?: boolean
    }
  | {
      readonly op: typeof LocalOp.Reply
      readonly id: number
      readonly errno: number
      readonly data?: Uint8Array
      readonly file?: number
      readonly pipe?: TransferPipe
      readonly count?: number
      readonly handles?: ReceivedTransfer["handles"]
      readonly truncated?: boolean
    }

export interface RuntimeLocalListener {
  /** Transfer to the trusted service. Requests and replies carry no runtime objects. */
  readonly port: MessagePort
  /** Open one regular file read-only for this service, relative to a host lease. */
  openFile(directory: number, name: string): Promise<string>
  /** Create an immutable, sealed, read-only memfd transfer handle for this service. */
  createMemfd(bytes: Uint8Array, options?: { readonly name?: string }): Promise<string>
  /** Duplicate a received regular file for readRects, independent of release(). */
  retainReadFileHandle(handle: string): Promise<number>
  closeReadFileHandle(file: number): Promise<void>
  /** Both ends are transfer IDs usable in send. Release the local copy after sending. */
  createPipe(): Promise<TransferPipe>
  /** One short read, up to 64 KiB. An empty result means EOF. */
  readPipe(handle: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>
  /** One short write of a nonempty chunk of at most 64 KiB. Returns bytes accepted. */
  writePipe(handle: string, data: Uint8Array, signal?: AbortSignal): Promise<number>
  release(handle: string): Promise<void>
  close(): Promise<void>
}
