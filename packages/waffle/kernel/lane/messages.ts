/** What the page, the Worker that answers all lanes and the Workers for one program send each other. */
import type { ForkFileReply } from "../worker/fork-files.ts"
import type { WorkerSetup } from "../worker/join.ts"
import type { FromWorker } from "../worker/messages.ts"
import type { Compiled, CompiledFile } from "../worker/program.ts"
import type { NumberedAdapter } from "./adapters.ts"
import type { CallerOptions } from "./caller.ts"
import type { Handing } from "./handing.ts"
import type { ToWaiting } from "./lane-host.ts"
import type { LaneBuffers } from "./layout.ts"

export interface RunnerInit extends CallerOptions {
  readonly lane: LaneBuffers
  /** On this comes what the Worker waits for. Without one the page sends it. */
  readonly port?: MessagePort | undefined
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
/** What a program with a `connect` waits for, or why there is none. */
export type Connection = { readonly port: MessagePort } | { readonly failed: string }
/** The page had lost its lock for a moment, and has it again. */
export interface LookAgain {
  readonly again: true
}
export type ToRunner = RunnerSetup | ToWaiting | Connection | LookAgain
/**
 * What that Worker says before its program begins, apart from its questions about the clock: it has its lock and sees the page's, or it
 * doesn't see that one, and waits for `LookAgain`, or its script is from another build than the page.
 */
export type RunnerLives =
  | { readonly lives: true }
  | { readonly otherLocks: true }
  | { readonly otherBuild: true }
/**
 * About the Workers for one program: the page is to make or to end one, to hand it what it waits for, to give its program a port, or to
 * tell why it can't run that. The last answers `unused`: nothing more comes about this adapter.
 */
export type RunnerNews =
  | { readonly wanted: number; readonly init: RunnerInit }
  | { readonly waiting: number; readonly given: ToWaiting }
  | { readonly starting: Starting }
  | { readonly spent: number }
  | { readonly refused: RefusedStart }
  | { readonly unneeded: number }
/** The page has no Worker for the runner `lost`, or has none any more. */
export interface RunnerLost {
  readonly lost: number
  /** It could take a program, and perhaps has. */
  readonly hasLived: boolean
}
export interface LaneSetup {
  /** How many Workers wait for the next program with each adapter. */
  readonly spare: number
  /** The page has had none yet, and opens the lanes for one. */
  readonly awaitsFirst: boolean
  readonly spins?: number
  readonly handing: Handing
  /** Those that files have. */
  readonly adapters: readonly NumberedAdapter[]
  /** What makes their calls. */
  readonly module: WebAssembly.Module
}
/** A program that a Worker was given, and that waits for a port. */
export interface Starting {
  readonly runner: number
  readonly adapter: number
  readonly pid: number
  readonly parentPid: number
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
  /** The number of one that no file has any more. */
  | { readonly unused: number }
  | RunnerLost
  | ForkFileReply
/** `LaneSetup.module` is from another build, and why. This Worker is of no use without it. */
export interface NotLinked {
  readonly notLinked: string
}
export type FromLaneWorker = FromWorker | RunnerNews | NotLinked
export const isRunnerNews = (message: FromLaneWorker): message is RunnerNews =>
  "wanted" in message ||
  "waiting" in message ||
  "starting" in message ||
  "spent" in message ||
  "refused" in message ||
  "unneeded" in message
