import type { Wasi } from "../../core/wasi.js"
import type { SignalDispatcher } from "../../proc/abi/signal-dispatcher.js"
import type { WorkerProcessClient } from "../../proc/worker-client.js"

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
}
