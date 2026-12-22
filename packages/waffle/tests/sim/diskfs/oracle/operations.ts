import type { NodeKind, PreparedMutation } from "../../../../vfs/types.js"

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

export interface SealedEntry {
  readonly name: Uint8Array
  readonly node: SealedNode
}

interface NamedOperation {
  readonly parent: bigint
  readonly name: Uint8Array
  readonly opId?: string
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

/** What the volume answered. */
export interface OperationReply {
  readonly mutationSeq: bigint
  /** The inode the operation created or changed. */
  readonly ino?: bigint
  /** Nothing changed: a no-op, or a receipt answered again. */
  readonly unchanged?: boolean
  /** The inodes below a published directory, by path from it, such as "/lib/index.js". */
  readonly treeInos?: ReadonlyMap<string, bigint>
}
