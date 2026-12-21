import { NodeKinds } from "../../core/node-kinds.js"
import { joinPathComponents } from "../bytes.js"
import { DiskfsDriver } from "../diskfs/engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { validatePending } from "../shared/pending.js"
import { isVirtualEtcParentRecord } from "../shared/virtual-localtime.js"
import { TmpfsDriver } from "../tmpfs.js"
import {
  ROOT_CALLER,
  MutationKind,
  WatchChangeKind,
  type BytePath,
  type PendingOptions,
  type PendingIdentity,
  type ParentLink,
} from "../types.js"
import type { PublicRootedInternals } from "./handles.js"

export async function createPendingFile(
  root: PublicRootedInternals,
  path: BytePath,
  options: PendingOptions,
): Promise<void> {
  const pending = { ...options }
  validatePending(pending)
  await root.engine.runRootedPublish(
    root.inner,
    path,
    { followFinalSymlink: false },
    async (ctx) => {
      if (ctx.trailingSlash)
        throw new VfsErrnoError(Errno.EINVAL, "Pending file requires a leaf name")
      if (isVirtualEtcParentRecord(ctx.parent)) {
        throw new VfsErrnoError(Errno.ENOENT, "Physical /etc directory does not exist")
      }
      if (!(ctx.driver instanceof TmpfsDriver || ctx.driver instanceof DiskfsDriver)) {
        throw new VfsErrnoError(Errno.ENOTSUP, "Mount does not support pending files")
      }
      const existing = await ctx.driver.lookup(ROOT_CALLER, ctx.parent.ino, ctx.leaf)
      if (!existing && (await ctx.isVirtualLocaltimeSlot())) {
        throw new VfsErrnoError(Errno.EEXIST, "File exists")
      }
      const result = await ctx.driver.apply(ROOT_CALLER, {
        kind: MutationKind.CREATE,
        nodeKind: NodeKinds.FILE,
        parent: ctx.parent.ino,
        name: ctx.leaf,
        mode: pending.mode,
        uid: ROOT_CALLER.uid,
        gid: ROOT_CALLER.gid,
        exclusive: true,
        pending,
      })
      const inode = result.inode!
      await ctx.emitMutation(
        WatchChangeKind.CREATE,
        inode.kind,
        inode.ino,
        inode.fileIdentity,
        result.mutationSeq,
        ctx.parent.ino,
        ctx.leaf,
      )
    },
  )
}

/** Under the namespace turn, find a live name below this root. The normal confined walk
 * checks mount boundaries and search permissions. Both drivers recheck identity at the move. */
export async function pendingPath(
  root: PublicRootedInternals,
  file: PendingIdentity,
): Promise<Uint8Array> {
  const { links } = await root.driver.getParentLinks(file.ino, Number.MAX_SAFE_INTEGER)
  for (const link of links) {
    const path = await relativeLink(root, link)
    if (path) return path
  }
  throw new VfsErrnoError(Errno.ESTALE, "Pending file is no longer linked under this root")
}

async function relativeLink(
  root: PublicRootedInternals,
  link: ParentLink,
): Promise<Uint8Array | undefined> {
  const components = [link.name]
  const visited = new Set<bigint>()
  let dir = link.parent
  while (dir !== root.inner.rootInode) {
    if (visited.has(dir)) return undefined
    visited.add(dir)
    const parent = await root.driver.getDirectoryParent(dir)
    if (!parent) return undefined
    components.push(parent.name)
    dir = parent.parent
  }
  return joinPathComponents(components.toReversed(), false)
}
