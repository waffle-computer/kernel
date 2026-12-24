/** What the page, the Workers that run programs and the one that checks large programs send each other. */
import type { Question } from "../core.ts"
import type { GraphicsReply, GraphicsRequest } from "../graphics/messages.ts"
import type { ToolReply, ToolRequest } from "./fork-tool.ts"
import type { WorkerSetup } from "./join.ts"
import type { Prepared } from "./prepare.ts"
import type { Compiled } from "./program.ts"
import type { KnownMemory } from "./shared-images.ts"

/** From the page. */
export type ToWorker =
  | { readonly setup: WorkerSetup }
  | { readonly compiled: Compiled }
  | { readonly shared: KnownMemory }
  | ToolReply
  | GraphicsReply
  | { readonly id: number; readonly op: string; readonly args: readonly unknown[] }
/** To the page. */
export type FromWorker =
  | { readonly ready: true }
  /** It has other Web Locks than the page, so the page could not see that it lives. It does nothing. */
  | { readonly otherLocks: true }
  | { readonly compiled: Compiled }
  /** A process waits for something that the page has to bring. */
  | { readonly asked: Question }
  | { readonly shared: KnownMemory }
  | ToolRequest
  | GraphicsRequest
  | {
      readonly id: number
      readonly value?: unknown
      readonly error?: string
      readonly text?: string
    }

export interface ToAdmission {
  readonly source: Uint8Array<ArrayBuffer>
  readonly checked: boolean
}
/** `isWrong`: the program is, and will be the next time. */
export type FromAdmission =
  | { readonly prepared: Prepared }
  | { readonly refused: string; readonly isWrong: boolean }
