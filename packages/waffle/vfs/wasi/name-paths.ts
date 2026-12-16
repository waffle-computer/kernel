import { EBADF, EINVAL } from "../../core/control/errno.js"
import type { FileHandle, ResolvedPath } from "../../core/filesystem.js"
import { decodePathBytes, encodePathBytes } from "../../core/path-bytes.js"
import { encodeTwoPaths } from "../transport/codec.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import type { TerminalReply } from "../transport/guest-client-encoding.js"
import { RenameFlagBit, StatFlagBit, VfsOpcode } from "../transport/lane-layout.js"
import { canonical, resolveTargetLocation } from "./adapter-helpers.js"
import { posixToWasiErrno } from "./errno-map.js"
import type { HandleRecord } from "./handle-records.js"

// The kernel requests behind names: creating a symbolic link or a hard link, removing and renaming
// a name, and reading a link's target. Errors come back as WASI errnos.

type Handles = ReadonlyMap<FileHandle, HandleRecord>

/** Create a symbolic link at `path` whose target is `target`. */
export function symlinkAt(
  client: VfsGuestClient,
  handles: Handles,
  path: ResolvedPath,
  target: string,
): number {
  if (!canonical(path.name, target)) return EINVAL
  const loc = resolveTargetLocation(handles, path)
  if (!loc) return EBADF
  const reply = client.invokeSync(
    VfsOpcode.SYMLINK_AT,
    loc.rooted ? StatFlagBit.ROOTED : 0,
    BigInt(loc.dirFd),
    0n,
    0n,
    encodeTwoPaths(encodePathBytes(target), encodePathBytes(loc.relPath)),
  )
  return posixToWasiErrno(reply.errno)
}

/**
 * The kernel's reply to reading the link `path` names under `dirFd`. An empty path reads the link
 * `dirFd` itself names, a path-only descriptor's, as `readlinkat(fd, "")` does.
 */
export function readlinkReply(
  client: VfsGuestClient,
  dirFd: number,
  path: string,
  rooted: boolean,
): TerminalReply {
  return client.invokeSync(
    VfsOpcode.READLINK_AT,
    rooted ? StatFlagBit.ROOTED : 0,
    BigInt(dirFd),
    0n,
    0n,
    encodePathBytes(path),
  )
}

/** The target of the link `path` names under `dirFd`, or a WASI errno. */
export function readlinkAt(
  client: VfsGuestClient,
  dirFd: number,
  path: string,
  rooted: boolean,
): string | number {
  const reply = readlinkReply(client, dirFd, path, rooted)
  if (reply.errno !== 0) return posixToWasiErrno(reply.errno)
  return decodePathBytes(reply.payload)
}

/** Create the hard link `to` for what `from` names; a followed `from` links its final target. */
export function linkAt(
  client: VfsGuestClient,
  handles: Handles,
  from: ResolvedPath,
  to: ResolvedPath,
): number {
  if (!canonical(from.name, to.name)) return EINVAL
  const src = resolveTargetLocation(handles, from)
  const dst = resolveTargetLocation(handles, to)
  if (!src || !dst) return EBADF
  const node = from.node === undefined ? undefined : handles.get(from.node)
  const follow = node?.kind === "transient" && node.follow
  const reply = client.invokeSync(
    VfsOpcode.LINK_AT,
    (src.rooted || dst.rooted ? RenameFlagBit.ROOTED : 0) | (follow ? RenameFlagBit.FOLLOW : 0),
    BigInt(src.dirFd),
    BigInt(dst.dirFd),
    0n,
    encodeTwoPaths(encodePathBytes(src.relPath), encodePathBytes(dst.relPath)),
  )
  return posixToWasiErrno(reply.errno)
}

/** Remove the name `path`: a directory's with `rmdir`, any other's with `unlink`. */
export function removeAt(
  client: VfsGuestClient,
  handles: Handles,
  path: ResolvedPath,
  directory: boolean,
): number {
  if (!canonical(path.name)) return EINVAL
  const loc = resolveTargetLocation(handles, path)
  if (!loc) return EBADF
  const reply = client.invokeSync(
    directory ? VfsOpcode.RMDIR_AT : VfsOpcode.UNLINK_AT,
    loc.rooted ? StatFlagBit.ROOTED : 0,
    BigInt(loc.dirFd),
    0n,
    0n,
    encodePathBytes(loc.relPath),
  )
  return posixToWasiErrno(reply.errno)
}

/** Rename `from` to `to`. */
export function renameAt(
  client: VfsGuestClient,
  handles: Handles,
  from: ResolvedPath,
  to: ResolvedPath,
): number {
  if (!canonical(from.name, to.name)) return EINVAL
  const src = resolveTargetLocation(handles, from)
  const dst = resolveTargetLocation(handles, to)
  if (!src || !dst) return EBADF
  const reply = client.invokeSync(
    VfsOpcode.RENAME_AT,
    src.rooted || dst.rooted ? RenameFlagBit.ROOTED : 0,
    BigInt(src.dirFd),
    BigInt(dst.dirFd),
    0n,
    encodeTwoPaths(encodePathBytes(src.relPath), encodePathBytes(dst.relPath)),
  )
  return posixToWasiErrno(reply.errno)
}
