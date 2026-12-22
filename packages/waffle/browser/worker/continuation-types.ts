import type { Wasi } from "../../core/wasi.js"
import type { SignalDispatcher } from "../../proc/abi/signal-dispatcher.js"
import type { WorkerProcessClient } from "../../proc/worker-client.js"
import type { CompletionKind } from "./message-types.js"

export const ForkError = {
  Protocol: "fork: invalid parent protocol",
  Capture: "fork: capture failed",
  Exhausted: "fork: continuation arena exhausted",
  Lost: "fork: rewind lost",
  Closed: "fork: closed import",
  Activation: "fork: child activation failed",
} as const

export interface Runner {
  readonly memory: WebAssembly.Memory
  state(): number
  arena(): number
  prepareSleep?(arena: number, length: number, chunks: number): number
  rewindThread(address: number, tid: number, startArg: number): void
  rewind(address: number): void
  start(): void
}

export interface LiveBindings {
  readonly wasi: Wasi
  readonly client: WorkerProcessClient
  readonly dispatcher: SignalDispatcher
  readonly imports: WebAssembly.Imports
  checkActive(): void
  canSleep?(): boolean
  startWakeClock?(): void
  /** Microseconds this thread has run, across its sleeps and execs. */
  threadTime(): number
}

export const RestoreMode = { FORK: "fork", SLEEP: "sleep" } as const
export type RestoreMode = (typeof RestoreMode)[keyof typeof RestoreMode]

export type ContinuationCompletion =
  | { readonly kind: typeof CompletionKind.EXIT; readonly code: number | null }
  | { readonly kind: typeof CompletionKind.SLEEP }
