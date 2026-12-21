import { decodePathBytes } from "../../core/path-bytes.js"
import { encodeBytePath } from "../bytes.js"
import type { VfsEngine } from "../engine.js"
import { realpathAt } from "../engine-wasi-ops.js"
import { traverseMountedChildren, type MountNode } from "../engine-helpers.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import type { VfsRootedFilesystem } from "../rooted.js"
import { ROOT_CALLER, type DirectoryEntry, type InodeId, type PathStat } from "../types.js"
import type { Entry, EntryMetadata, HostResolvedPath } from "./protocol.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { isVirtualLocaltimeRecord, VIRTUAL_LOCALTIME_PATH } from "../shared/virtual-localtime.js"

export async function lookupPath(engine: VfsEngine, path: string): Promise<Entry | undefined> {
  const raw = encodeBytePath(path)
  let resolved: Awaited<ReturnType<VfsEngine["lookupPath"]>>
  try {
    resolved = await engine.lookupPath(raw)
  } catch (err) {
    if (isVfsErrnoError(err) && (err.errno === Errno.ENOENT || err.errno === Errno.EISDIR)) {
      return undefined
    }
    throw err
  }
  const { inode } = resolved
  if (resolved.kind === NodeKinds.SYMLINK) {
    return {
      ...entryTimes(inode),
      kind: NodeKinds.SYMLINK,
      target: decodePathBytes(resolved.link),
    }
  }
  if (resolved.kind === "leaf") return leafMetadata(inode)
  const { root, mount } = resolved
  try {
    const children = await lookupChildren(root, mount)
    return { ...entryTimes(inode), kind: "dir", children }
  } finally {
    await root.close()
  }
}

export async function readlinkPath(engine: VfsEngine, path: string): Promise<string> {
  const bytes = await engine.readlinkPath(encodeBytePath(path), ROOT_CALLER)
  return decodePathBytes(bytes)
}

/**
 * Walk an absolute path as POSIX does (`..` after a missing or non-directory component fails)
 * and name it canonically: intermediate symlinks resolve, a final symlink does not.
 */
export async function resolvePath(
  engine: VfsEngine,
  path: string,
): Promise<HostResolvedPath | undefined> {
  if (!path.startsWith("/")) {
    throw new VfsErrnoError(Errno.EINVAL, "Path resolution requires an absolute path")
  }
  const host = engine.wasiOpsHost()
  let target: Awaited<ReturnType<typeof host.resolve>>
  try {
    target = await host.resolve(encodeBytePath(path), host.policyFor(ROOT_CALLER, false))
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return undefined
    throw err
  }
  if (target.kind === "missing") return undefined
  const { inode } = target
  const canonical = async (raw: string) =>
    decodePathBytes(await realpathAt(engine, encodeBytePath(raw)))
  if (inode.kind === NodeKinds.DIRECTORY) return { path: await canonical(path), kind: "dir" }
  if (isVirtualLocaltimeRecord(inode)) {
    return {
      path: VIRTUAL_LOCALTIME_PATH,
      kind: NodeKinds.SYMLINK,
      target: decodePathBytes(host.readVirtualLocaltime().target),
    }
  }
  // A non-directory leaf is a real name: no trailing slash, `.` or `..` survived the walk.
  const slash = path.lastIndexOf("/")
  const parent = await canonical(path.slice(0, slash) || "/")
  const resolved = `${parent === "/" ? "" : parent}/${path.slice(slash + 1)}`
  if (inode.kind === NodeKinds.SYMLINK) {
    return {
      path: resolved,
      kind: NodeKinds.SYMLINK,
      target: await readlinkPath(engine, resolved),
    }
  }
  return { path: resolved, kind: leafKind(inode.kind) }
}

function entryTimes(stat: Pick<PathStat, "ino" | "mtimeNs" | "ctimeNs">) {
  return {
    ino: Number(stat.ino),
    mtime: Number(stat.mtimeNs / 1_000_000n),
    ctime: Number(stat.ctimeNs / 1_000_000n),
  }
}

function leafMetadata(stat: Pick<PathStat, "kind" | "ino" | "mtimeNs" | "ctimeNs">) {
  const times = entryTimes(stat)
  return { ...times, kind: leafKind(stat.kind) }
}

/** A leaf's public kind: sockets and FIFOs by name, and every other non-directory a file. */
function leafKind(kind: PathStat["kind"]): "file" | "socket" | "fifo" {
  if (kind === NodeKinds.SOCKET) return "socket"
  if (kind === NodeKinds.FIFO) return "fifo"
  return "file"
}

async function lookupChildren(root: VfsRootedFilesystem, mount: MountNode) {
  const children = new Map<string, EntryMetadata>()
  for await (const page of root.readdir(".", { pageEntries: 256 })) {
    for (const entry of page) {
      const metadata = await listedChildMetadata(mount, root.rootInode, entry)
      if (metadata === undefined) continue
      // The lossless codec gives each raw name its own key, which looks the same child up again.
      children.set(decodePathBytes(entry.name), metadata)
    }
  }
  return children
}

async function listedChildMetadata(
  mount: MountNode,
  dir: InodeId,
  entry: DirectoryEntry,
): Promise<EntryMetadata | undefined> {
  try {
    // The directory snapshot holds raw names and inode IDs even after a rename or unlink.
    const found = await mount.driver.lookup(ROOT_CALLER, dir, entry.name)
    if (found?.inode.ino !== entry.ino) return undefined
    const target = await traverseMountedChildren(
      mount,
      found.inode,
      found.entryVersion,
      ROOT_CALLER,
      false,
    )
    const { inode } = target
    if (inode.kind === NodeKinds.DIRECTORY) return { ...entryTimes(inode), kind: "dir" }
    if (inode.kind !== NodeKinds.SYMLINK) return leafMetadata(inode)
    const link = await target.mount.driver.readlink(ROOT_CALLER, inode.ino)
    return { ...entryTimes(inode), kind: NodeKinds.SYMLINK, target: decodePathBytes(link.target) }
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return undefined
    throw err
  }
}
