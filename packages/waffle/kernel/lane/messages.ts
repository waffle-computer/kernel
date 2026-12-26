/** What the page, the Worker that answers all lanes and the Workers for one program send each other. */
import type { ForkFileReply } from "../worker/fork-files.ts"
import type { WorkerSetup } from "../worker/join.ts"
import type { FromWorker } from "../worker/messages.ts"
import type { Compiled, CompiledFile } from "../worker/program.ts"
import type { NumberedAdapter } from "./adapters.ts"
import type { CallerOptions } from "./caller.ts"
import type { LaneBuffers } from "./layout.ts"

export interface RunnerInit extends CallerOptions {
  readonly lane: LaneBuffers
  readonly port: MessagePort
}
/** To the Worker for one program. */
export interface RunnerSetup extends RunnerInit {
  /** The page's `TABLES_VERSION`. */
  readonly version: number
  /** Its Web Lock, by which the page sees that it lives. */
  readonly lockName: string
  /** One that the page has. */
  readonly pageLock: string
}
/**
 * The first message of that Worker, apart from its questions about the clock: it has its lock, or other locks than the page, or its
 * script is from another build.
 */
export type RunnerLives =
  | { readonly lives: true }
  | { readonly otherLocks: true }
  | { readonly otherBuild: true }
/** About the Workers for one program: the page is to make or to end one, or to tell why one can't run its program. */
export type RunnerNews =
  | { readonly wanted: number; readonly init: RunnerInit }
  | { readonly spent: number }
  | { readonly refused: RefusedStart }
/** The page has no Worker for the runner `lost`, or has none any more. */
export interface RunnerLost {
  readonly lost: number
  /** It could take a program, and perhaps has. */
  readonly hasLived: boolean
}
export interface LaneSetup {
  /** How many Workers wait for a program. */
  readonly spare: number
  readonly spins?: number
  /** Those that the page has told of so far. */
  readonly adapters: readonly NumberedAdapter[]
  /** What makes their calls in Rust, in a page that has its core in Rust. */
  readonly module?: WebAssembly.Module | undefined
}
/** A program that could not run, because its adapter could not. */
export interface RefusedStart {
  /** The path that it was started by. */
  readonly program: string
  readonly adapter: number
  readonly why: string
}
export type ToLaneWorker =
  | { readonly setup: WorkerSetup; readonly lanes: LaneSetup }
  | { readonly compiled: Compiled }
  | { readonly compiledFile: CompiledFile }
  | { readonly shared: unknown }
  | { readonly adapter: NumberedAdapter }
  | RunnerLost
  | ForkFileReply
export type FromLaneWorker = FromWorker | RunnerNews
export const isRunnerNews = (message: FromLaneWorker): message is RunnerNews =>
  "wanted" in message || "spent" in message || "refused" in message
