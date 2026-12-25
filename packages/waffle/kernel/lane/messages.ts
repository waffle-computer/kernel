/** What the page, the Worker that answers all lanes and the Workers for one program send each other. */
import type { FilesReply } from "../worker/fork-files.ts"
import type { ToolReply } from "../worker/fork-tool.ts"
import type { WorkerSetup } from "../worker/join.ts"
import type { FromWorker } from "../worker/messages.ts"
import type { Compiled, CompiledFile } from "../worker/program.ts"
import type { CallerOptions } from "./caller.ts"
import type { LaneBuffers } from "./layout.ts"

export interface RunnerInit extends CallerOptions {
  readonly lane: LaneBuffers
  readonly port: MessagePort
}
export interface LaneSetup {
  /** How many Workers wait for a program. */
  readonly spare: number
  readonly spins?: number
}
export type ToLaneWorker =
  | { readonly setup: WorkerSetup; readonly lanes: LaneSetup }
  | { readonly compiled: Compiled }
  | { readonly compiledFile: CompiledFile }
  | { readonly shared: unknown }
  | { readonly lost: number }
  | ToolReply
  | FilesReply
export type FromLaneWorker =
  | FromWorker
  | { readonly wanted: number; readonly init: RunnerInit }
  | { readonly spent: number }
