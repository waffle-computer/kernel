import type { EntryVersion, NodeKind, PreparedMutation } from "../../../../vfs/types.js"
import type { NodeFacts } from "./logical-tree.js"

/** Everything a volume can be asked that changes what a program sees. */
export const OperationKind = {
  MUTATION: "mutation",
  /** `commitFileStage` and `commitCompleteFile`: a new file takes the name. */
  INSTALL_FILE: "install-file",
  /** `replaceContentFromStage` and `replaceContentComplete`: the same file, new bytes. */
  REPLACE_CONTENT: "replace-content",
  INSTALL_SYMLINK: "install-symlink",
  PUBLISH_TREE: "publish-tree",
  UNPUBLISH_TREE: "unpublish-tree",
} as const
export type OperationKind = (typeof OperationKind)[keyof typeof OperationKind]

/** A directory to publish. One object under two names is one file with two links. */
export interface SealedNode {
  readonly kind: NodeKind
  readonly mode: number
  readonly uid: number
  readonly gid: number
  /** File bytes or link target. */
  readonly bytes?: Uint8Array
  readonly entries?: readonly SealedEntry[]
  /** Links to a sealed file already on the volume; the other fields are ignored. */
  readonly linkTo?: bigint
}

interface SealedEntry {
  readonly name: Uint8Array
  readonly node: SealedNode
}

interface NamedOperation {
  readonly parent: bigint
  readonly name: Uint8Array
  readonly opId?: string
  /** It only applies to a certain version of what has the name. */
  readonly isConditional: boolean
  /** The inode it expects there, if the volume told that very version of the name. */
  readonly expects?: bigint
  /** The name has to be free. */
  readonly exclusive?: boolean
  /** The versions of the links that led to the name. */
  readonly links?: string
}

/** The request as plain data. The model needs nothing from the volume to know its result. */
export type DiskOperation =
  | { readonly kind: typeof OperationKind.MUTATION; readonly tx: PreparedMutation }
  | (NamedOperation & {
      readonly kind: typeof OperationKind.INSTALL_FILE
      readonly bytes: Uint8Array
      readonly mode: number
      readonly uid: number
      readonly gid: number
      readonly sealed: boolean
      readonly fingerprint?: Uint8Array
      /** To leave it out is another request than `false`, as it is to the volume. */
      readonly ifSingleLink?: boolean
    })
  | (NamedOperation & {
      readonly kind: typeof OperationKind.REPLACE_CONTENT
      readonly bytes: Uint8Array
      /** The bytes a pending file waited for. They change neither its times nor its versions. */
      readonly fill: boolean
    })
  | (NamedOperation & {
      readonly kind: typeof OperationKind.INSTALL_SYMLINK
      readonly target: Uint8Array
    })
  | (NamedOperation & {
      readonly kind: typeof OperationKind.PUBLISH_TREE
      readonly tree: SealedNode
    })
  | (NamedOperation & {
      readonly kind: typeof OperationKind.UNPUBLISH_TREE
      readonly opId: string
    })

/** Everything but a plain mutation can be given an ID, and is then answered once. */
export type PublicOperation = Exclude<
  DiskOperation,
  { readonly kind: typeof OperationKind.MUTATION }
>

export function nameOfOperation(operation: DiskOperation): string {
  return operation.kind === OperationKind.MUTATION ? operation.tx.kind : operation.kind
}

/** What an answer says besides the number of the change. */
export interface AnswerDetails {
  readonly inode?: NodeFacts
  /** What lost its name to the inode. */
  readonly replaced?: NodeFacts
  readonly exchanged?: NodeFacts
  readonly removed?: boolean
  readonly newOffset?: bigint
  /** The version of the name that was asked for. */
  readonly name?: string
  /** What a publication says of its name, which its receipt keeps. */
  readonly version?: EntryVersion
}

/** What the volume answered. */
export interface OperationReply {
  readonly mutationSeq: bigint
  /** The inode the operation created or changed. */
  readonly ino?: bigint
  /** The volume says that nothing changed: a no-op, or a receipt answered again. */
  readonly unchanged?: boolean
  /** How many bytes the volume says a write stored. */
  readonly bytesWritten?: number
  /** The inodes below a published directory, by path from it, such as "/lib/index.js". */
  readonly treeInos?: ReadonlyMap<string, bigint>
  /** Everything else, so that a field the volume left out is missed. */
  readonly details?: AnswerDetails
}
