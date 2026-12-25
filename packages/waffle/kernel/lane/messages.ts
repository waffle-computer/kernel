/** What the page, the Worker that answers all lanes and the Workers for one program send each other. */
import type { ToolReply } from "../worker/fork-tool.ts"
import type { WorkerSetup } from "../worker/join.ts"
import type { FromWorker } from "../worker/messages.ts"
import type { Compiled } from "../worker/program.ts"
import type { NumberedAdapter } from "./adapters.ts"
import type { CallerOptions } from "./caller.ts"
import type { LaneBuffers } from "./layout.ts"

export interface RunnerInit extends CallerOptions {
  readonly lane: LaneBuffers
  readonly port: MessagePort
}
/** What a program with a `connect` waits for. */
export type Connection =
  | {
      readonly port: MessagePort
      /** To be held for as long as the program can run. */
      readonly lock: string
      /** One that the page has. */
      readonly pageLock: string
    }
  /** Why there is none. */
  | { readonly failed: string }
/** The page had lost its lock for a moment, and has it again. */
export interface LookAgain {
  readonly again: true
}
export type ToRunner = RunnerInit | Connection | LookAgain
/**
 * What a Worker that gets a port says before its program begins, apart from its questions about the clock. It has its lock and sees the
 * page's, or it doesn't see that one, and waits for the page's word.
 */
export type RunnerLives =
  | { readonly lives: true; readonly otherLocks?: never }
  | { readonly otherLocks: true; readonly lives?: never }
export interface LaneSetup {
  /** How many Workers wait for a program. */
  readonly spare: number
  readonly spins?: number
  /** Those that the page has told of so far. */
  readonly adapters: readonly NumberedAdapter[]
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
  | { readonly shared: unknown }
  | { readonly lost: number }
  | { readonly adapter: NumberedAdapter }
  | ToolReply
/** About the Workers for one program. */
export type RunnerNews =
  | { readonly wanted: number; readonly init: RunnerInit }
  | { readonly starting: Starting }
  | { readonly spent: number }
  | { readonly refused: RefusedStart }
export type FromLaneWorker = FromWorker | RunnerNews
export const isRunnerNews = (message: FromLaneWorker): message is RunnerNews =>
  "wanted" in message || "starting" in message || "spent" in message || "refused" in message
