import type { Durability, OperationReceipt } from "../../../vfs/public/types.js"
import type { CommitReceipt, EntryVersion } from "../../../vfs/types.js"

/** Everything the page program asks of the kernel. */
export const PageRequestKind = {
  /** Start the kernel on its volume. */
  MOUNT: "mount",
  OPEN: "open",
  WRITE: "write",
  TRUNCATE: "truncate",
  REPLACE_FILE: "replace-file",
  REPLACE_CONTENT: "replace-content",
  MKDIR: "mkdir",
  RENAME: "rename",
  UNLINK: "unlink",
  RMDIR: "rmdir",
  LINK: "link",
  SYMLINK: "symlink",
  CHMOD: "chmod",
  READ_FILE: "read-file",
  /** Make everything the volume has answered so far survive a crash. */
  SYNC: "sync",
  /** Anything about a handle or a stage. No name on the volume can stand in its way. */
  HANDLE: "handle",
} as const
export type PageRequestKind = (typeof PageRequestKind)[keyof typeof PageRequestKind]

/** Open for reading and writing, and create it if nothing has the name. */
export interface OpenRequest {
  readonly kind: typeof PageRequestKind.OPEN
  readonly path: string
}

interface PublishRequest {
  readonly path: string
  readonly bytes: Uint8Array
  readonly operation: string
  readonly isDurable: boolean
}

/** One request in the page's own words. A write names its file by the request that opened it. */
export type PageRequest =
  | { readonly kind: typeof PageRequestKind.MOUNT }
  | OpenRequest
  | {
      readonly kind: typeof PageRequestKind.WRITE
      readonly file: OpenRequest
      readonly offset: bigint
      readonly bytes: Uint8Array
    }
  | {
      readonly kind: typeof PageRequestKind.TRUNCATE
      readonly file: OpenRequest
      readonly size: bigint
    }
  | (PublishRequest & { readonly kind: typeof PageRequestKind.REPLACE_FILE })
  | (PublishRequest & { readonly kind: typeof PageRequestKind.REPLACE_CONTENT })
  | {
      readonly kind: typeof PageRequestKind.MKDIR
      readonly path: string
      readonly recursive: boolean
    }
  | {
      readonly kind: typeof PageRequestKind.RENAME
      readonly from: string
      readonly to: string
      readonly exchange: boolean
    }
  | { readonly kind: typeof PageRequestKind.UNLINK; readonly path: string }
  | { readonly kind: typeof PageRequestKind.RMDIR; readonly path: string }
  | { readonly kind: typeof PageRequestKind.LINK; readonly from: string; readonly to: string }
  | {
      readonly kind: typeof PageRequestKind.SYMLINK
      readonly target: string
      readonly path: string
    }
  | { readonly kind: typeof PageRequestKind.CHMOD; readonly path: string; readonly mode: number }
  | { readonly kind: typeof PageRequestKind.READ_FILE; readonly path: string }
  | { readonly kind: typeof PageRequestKind.SYNC }
  | {
      readonly kind: typeof PageRequestKind.HANDLE
      readonly what: string
      readonly bytes?: Uint8Array
    }

/** Whether something was removed, how many bytes were written, or the bytes that were read. */
export type PageValue = boolean | number | Uint8Array

/** What the kernel told the page. */
export interface PageAnswer {
  readonly value?: PageValue
  /** What a publication says of itself: the change it made, and what a crash can do to it. */
  readonly mutation?: bigint
  readonly durability?: Durability
  readonly version?: EntryVersion
  /** The proof that came with it, if the kernel says the change is safe on the disk. */
  readonly receipt?: CommitReceipt | OperationReceipt
}

/** Hears what becomes of one request, at the moment the page knows. */
export interface AskedRequest {
  done(answer: PageAnswer): void
  refused(errno: number, message: string): void
}

/** Told of every request before the kernel is. */
export type AskPage = (request: PageRequest) => AskedRequest
