/** What the page, the Workers that run programs and the one that checks large programs send each other. */
import type { FromPage, ToPage } from "../shared-memory/delivery/mail.ts"
import type { Question } from "./task/questions.ts"
import type { GraphicsReply, GraphicsRequest } from "../graphics/messages.ts"
import type { ForkFileReply, ForkFileRequest } from "./fork-files.ts"
import type { WorkerSetup } from "./start/join.ts"
import type { Prepared } from "./first-memory.ts"
import type { GoAhead, Here, OtherLocksSaid } from "./start/seen.ts"
import type { Compiled, CompiledFile } from "./program.ts"
import type { KnownMemory } from "./shared-images.ts"
import type { UnloadedFile } from "../shared-memory/exchange/unloaded.ts"

/** From the page. */
export type ToWorker =
  | FromPage
  | { readonly setup: WorkerSetup }
  | { readonly compiled: Compiled }
  | { readonly compiledFile: CompiledFile }
  | { readonly shared: KnownMemory }
  | GoAhead
  | GraphicsReply
  | ForkFileReply
  | { readonly id: number; readonly op: string; readonly args: readonly unknown[] }
/** To the page. */
export type FromWorker =
  | ToPage
  | Here
  | { readonly ready: true }
  /** Its script and the page have other tables. It does nothing. */
  | { readonly otherBuild: true }
  | OtherLocksSaid
  | { readonly compiled: Compiled; readonly bytes?: Uint8Array | undefined }
  | { readonly compiledFile: CompiledFile }
  /** A process waits for something that the page has to bring. */
  | { readonly asked: Question }
  | { readonly shared: KnownMemory }
  | GraphicsRequest
  | ForkFileRequest
  /** For the page's owner, who can put it right. */
  | { readonly problem: string }
  /** The same about a file of the runtime. */
  | { readonly unloaded: UnloadedFile }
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
