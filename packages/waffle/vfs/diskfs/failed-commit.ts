import { Errno, VfsErrnoError } from "../errno.js"
import { MutationKind, type InodeId, type PreparedMutation } from "../types.js"

/**
 * Operations that neither add data nor free any. Other file systems take them when full. For a saved
 * file they copy tree pages, so the next commit may grow, by no more than the size of the tree.
 */
const INODE_MUTATIONS: ReadonlySet<PreparedMutation["kind"]> = new Set([
  MutationKind.CHMOD,
  MutationKind.SET_TIMES,
])

/** Operations that may free space once a commit lands. */
const FREEING_MUTATIONS: ReadonlySet<PreparedMutation["kind"]> = new Set([
  MutationKind.UNLINK,
  MutationKind.RMDIR,
  MutationKind.RENAME,
])

/** Whether the next commit may need less room after `tx`. */
export function mayFreeSpace(tx: PreparedMutation): boolean {
  return !INODE_MUTATIONS.has(tx.kind)
}

/** Whether a full volume still takes `tx`. A truncate may also make a file longer, as a write does. */
export async function fitsFullVolume(
  tx: PreparedMutation,
  sizeOf: (inode: InodeId) => Promise<bigint | undefined>,
): Promise<boolean> {
  if (tx.kind !== MutationKind.TRUNCATE) {
    return FREEING_MUTATIONS.has(tx.kind) || INODE_MUTATIONS.has(tx.kind)
  }
  const size = await sizeOf(tx.inode)
  return size === undefined || tx.size <= size
}

/** How long a write refused for a failed commit leaves the disk alone, if nothing else changed. */
const RETRY_FOR_WRITE_MS = 1_000

/** Waiting blocks below which looking for ones nothing names is not worth a walk. */
const DROP_MIN_BLOCKS = 64

/** The last commit failed without faulting the volume, and its writes wait in memory. */
export class FailedCommit {
  private readonly failedAt = performance.now()
  private changed = false

  /** `waiting` is how many blocks the commit left in memory. */
  constructor(
    readonly cause: unknown,
    private waiting: number,
  ) {}

  /** An operation was applied since, such as a delete: the next commit may need less room. */
  noteChange(): void {
    this.changed = true
  }

  /**
   * Whether a write that adds data is worth another commit, which writes everything unsaved again.
   * A program that ignores the refusal and keeps writing would otherwise repeat that every time.
   */
  retryDueForWrite(): boolean {
    return this.changed || performance.now() - this.failedAt >= RETRY_FOR_WRITE_MS
  }

  /** Whether the blocks in memory doubled since they were last looked through for useless ones. */
  dropDue(pending: number): boolean {
    return pending >= DROP_MIN_BLOCKS && pending >= 2 * this.waiting
  }

  noteDropped(waiting: number): void {
    this.waiting = waiting
  }
}

/** How a release's final commit ended: why it failed, and why writes may be unsaved. */
export interface FinalCommit {
  readonly failed: readonly unknown[]
  readonly unsaved: readonly unknown[]
}

export const COMMITTED: FinalCommit = { failed: [], unsaved: [] }

/** Why a release lost writes, if it did. `dropped` is whether it left work no commit holds. */
export function lostWrites({ failed, unsaved }: FinalCommit, dropped: boolean): readonly unknown[] {
  if (failed.length > 0) return failed
  if (unsaved.length > 0 || !dropped) return unsaved
  return [new VfsErrnoError(Errno.EIO, "The volume lost its storage before it was saved")]
}
