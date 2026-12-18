import { NodeKinds } from "../../core/node-kinds.js"
import type { InodeId } from "../types.js"
import type { DiskInode } from "./codec.js"

/** The inodes that open descriptors and roots hold, which keeps unlinked ones alive. */
export class OpenInodes {
  private readonly refs = new Map<InodeId, number>()
  /** Former parents of removed directories that are still open, for `..` (Linux keeps d_parent). */
  private readonly removedDirParents = new Map<InodeId, InodeId>()

  has(inode: InodeId): boolean {
    return this.refs.has(inode)
  }

  retain(inode: InodeId): void {
    this.refs.set(inode, (this.refs.get(inode) ?? 0) + 1)
  }

  /** Whether that was the inode's last reference. */
  release(inode: InodeId): boolean {
    const next = (this.refs.get(inode) ?? 0) - 1
    if (next > 0) {
      this.refs.set(inode, next)
      return false
    }
    this.refs.delete(inode)
    this.removedDirParents.delete(inode)
    return true
  }

  /** `parent` no longer names `child`. */
  noteUnlinked(child: DiskInode, parent: InodeId): void {
    if (child.kind !== NodeKinds.DIRECTORY || !this.refs.has(child.ino)) return
    this.removedDirParents.set(child.ino, parent)
  }

  removedParentOf(inode: InodeId): InodeId | undefined {
    return this.removedDirParents.get(inode)
  }
}
