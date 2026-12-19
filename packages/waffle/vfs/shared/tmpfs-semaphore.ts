import { SEM_FILE_BYTES, SEM_VALUE_MAX } from "../../core/wasi/semaphore-constants.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { EventWaitToken } from "../kernel/event-waits.js"
import type { CowPage, TmpfsBudget } from "../tmpfs-budget.js"
import { BLOCK_SIZE, type InodeId, type NodeKind } from "../types.js"
import {
  assertWriteAllowedBySeals,
  makeWritableCowPage,
  type TmpfsSharedNode,
} from "./tmpfs-shared.js"

const COUNT_BYTES = Uint32Array.BYTES_PER_ELEMENT

/** What every process attached to one semaphore file shares, beside the count in the file. */
export interface InodeSemaphore {
  attachments: number
  readonly waiters: Set<EventWaitToken>
}

interface SemaphoreNode extends TmpfsSharedNode {
  readonly kind: NodeKind
  readonly inodeSealed: boolean
}

function assertSemaphoreSize(node: SemaphoreNode): void {
  if (node.size < BigInt(SEM_FILE_BYTES))
    throw new VfsErrnoError(Errno.EINVAL, "Semaphore file is too short")
}

function assertUnsealed(node: SemaphoreNode): void {
  if (node.inodeSealed) throw new VfsErrnoError(Errno.EPERM, "Semaphore file is sealed")
}

/** Refuse a file that cannot hold a semaphore. Its count may still be out of range. */
function assertSemaphoreFile(node: SemaphoreNode): void {
  if (node.kind !== NodeKinds.FILE)
    throw new VfsErrnoError(Errno.EINVAL, "A semaphore needs a regular file")
  if (node.activeMapping)
    throw new VfsErrnoError(Errno.EBUSY, "A shared mapping already holds the file")
  assertSemaphoreSize(node)
  assertUnsealed(node)
  assertWriteAllowedBySeals(node)
}

function countView({ bytes }: CowPage): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, COUNT_BYTES)
}

function needsFirstPage(node: SemaphoreNode): boolean {
  const page = node.pages.get(0)
  return !page || page.refs > 1
}

/** What the semaphores need of the filesystem that holds their files. */
interface SemaphoreFiles {
  budget(): TmpfsBudget
  find(inode: InodeId): SemaphoreNode | undefined
  require(inode: InodeId): SemaphoreNode
  /** Let go of pages kept for a revision no reader holds, so that only live ones share them. */
  dropIdleRevision(inode: InodeId): void
  contentChanged(inode: InodeId): void
  releasePage(cow: CowPage): void
  retainOpen(inode: InodeId): void
  releaseOpen(inode: InodeId): void
}

/**
 * The named semaphores of one tmpfs, by the inode that holds the count. Nothing here awaits, so
 * no other process sees a step between a caller's read of a count and its store.
 */
export class TmpfsSemaphores {
  constructor(private readonly files: SemaphoreFiles) {}

  /**
   * Attach a process to a file. The attachment holds the inode open, and the file gets a first
   * page of its own, so that a post normally needs no memory.
   */
  attach(inode: InodeId): InodeSemaphore {
    const node = this.files.require(inode)
    assertSemaphoreFile(node)
    this.files.dropIdleRevision(inode)
    if (needsFirstPage(node)) {
      this.files.budget().reserve(BLOCK_SIZE)
      this.ownFirstPage(node)
    }
    return this.retain(inode)
  }

  /** Add an attachment to a file that already is a semaphore, for a forked process. */
  retain(inode: InodeId): InodeSemaphore {
    const node = this.files.require(inode)
    node.semaphore ??= { attachments: 0, waiters: new Set() }
    node.semaphore.attachments++
    this.files.retainOpen(inode)
    return node.semaphore
  }

  release(inode: InodeId): void {
    const node = this.files.find(inode)
    if (!node?.semaphore) return
    node.semaphore.attachments--
    if (node.semaphore.attachments === 0) node.semaphore = undefined
    this.files.releaseOpen(inode)
  }

  /** The count, the file's first word. Whoever may write the file may have changed it. */
  count(inode: InodeId): number {
    const node = this.files.require(inode)
    assertSemaphoreSize(node)
    const page = node.pages.get(0)
    if (!page) return 0
    const count = countView(page).getUint32(0, true)
    if (count > SEM_VALUE_MAX)
      throw new VfsErrnoError(Errno.EINVAL, "Semaphore count is out of range")
    return count
  }

  /**
   * Replace the count as a 4-byte write would. POSIX gives `sem_post` no error for a full
   * filesystem, so a page it still needs is charged past the budget: one that a live revision of
   * the file shares, or one that a truncate dropped. Each such page stands for one revision, and
   * later allocations wait for its release. `F_SEAL_FUTURE_WRITE` stops new semaphores and not
   * this one, as it leaves a shared mapping writable, and `F_SEAL_WRITE` is refused meanwhile.
   */
  store(inode: InodeId, count: number): void {
    const node = this.files.require(inode)
    assertUnsealed(node)
    this.files.dropIdleRevision(inode)
    if (needsFirstPage(node)) this.files.budget().charge(BLOCK_SIZE)
    countView(this.ownFirstPage(node)).setUint32(0, count, true)
    this.files.contentChanged(inode)
  }

  private ownFirstPage(node: SemaphoreNode): CowPage {
    const release = (cow: CowPage) => this.files.releasePage(cow)
    return makeWritableCowPage(node.pages, 0, node.pages.get(0), release)
  }
}
