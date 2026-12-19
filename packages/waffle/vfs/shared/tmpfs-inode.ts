import type { CowPage } from "../tmpfs-budget.js"
import type { InodeId, DirectoryEntry, NodeKind, ParentLink } from "../types.js"
import type { InodeSemaphore } from "./tmpfs-semaphore.js"
import type { TmpfsActiveMapping } from "./tmpfs-shared.js"

export interface TmpDirEntry {
  readonly name: Uint8Array
  readonly key: string
  readonly inode: TmpInode
  readonly entryVersion: bigint
}

interface CowDirSnapshot {
  readonly entries: readonly DirectoryEntry[]
  refs: number
  chargedBytes: number
}

export interface SharedRevisionPages {
  readonly pages: Map<number, CowPage>
  refs: number
}

export interface TmpInode {
  pendingDigest?: string
  readonly ino: InodeId
  readonly kind: NodeKind
  readonly fileIdentity: string
  mode: number
  uid: number
  gid: number
  nlink: bigint
  size: bigint
  atimeNs: bigint
  mtimeNs: bigint
  ctimeNs: bigint
  contentSeq: bigint
  metadataSeq: bigint
  dirRevision: bigint
  inodeSealed: boolean
  treeSealed: boolean
  readonly sealable: boolean
  fileSeals: number
  readonly memfdName: Uint8Array | undefined
  activeMapping: TmpfsActiveMapping | undefined
  semaphore?: InodeSemaphore | undefined
  openRefs: number
  revisionRefs: number
  pages: Map<number, CowPage>
  sharedRevisionPages: SharedRevisionPages | undefined
  readonly entries: Map<string, TmpDirEntry>
  readonly sortedEntries: TmpDirEntry[]
  sharedSnapshot: CowDirSnapshot | undefined
  dirParent: ParentLink | undefined
  /** The parent a removed directory had; the inode keeps it until reclaimed. */
  removedFrom?: InodeId
  readonly parentLinks: Map<string, ParentLink>
  symlinkTarget: Uint8Array | undefined
}

export interface PinnedRevision {
  readonly inode: InodeId
  readonly contentVersion: string
  readonly size: bigint
  readonly shared: SharedRevisionPages
  readonly pages: Map<number, CowPage>
}
