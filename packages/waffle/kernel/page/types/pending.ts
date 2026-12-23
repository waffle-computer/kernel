/** Files whose contents come when somebody opens them. */
import type { InodeId, InodeVersion } from "./rooted.ts"

export interface PendingIdentity {
  readonly ino: InodeId
  readonly version: Pick<InodeVersion, "file" | "content">
}

export interface PendingFile extends PendingIdentity {
  readonly sha256: string
  readonly size: bigint
}

export type PendingHandler = (file: PendingFile, signal: AbortSignal) => Promise<void>

export interface PendingOptions {
  readonly mode: number
  readonly size: bigint
  readonly sha256: string
}
