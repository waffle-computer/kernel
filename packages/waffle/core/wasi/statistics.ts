// The libc profile's filesystem and system statistics imports
// (docs/host-abi.md#filesystem-and-system-statistics). The kernel encodes each record; these
// imports check the caller's buffer and copy the record in.
import { descriptorHandle } from "../descriptor-binding.js"
import type { Descriptor } from "../descriptors.js"
import type { DescriptorPath } from "../fd-reopen.js"
import { RestartClass, RestartError, runInterruptibleImport } from "../control/signal-restart.js"
import { RIGHT_FD_FILESTAT_GET, RIGHT_PATH_FILESTAT_GET } from "../rights.js"
import {
  EACCES,
  EFAULT,
  EINTR,
  EINVAL,
  ENOENT,
  ENOSYS,
  LOOKUP_SYMLINK_FOLLOW,
  SUCCESS,
  followsFinal,
  lookupFlags,
  readPathOperand,
  wasiRooted,
  type WasiState,
} from "./constants.js"
import { withDescriptor } from "./descriptor-call.js"
import { resolveMissedPath, withPathDir, type PathDir } from "./paths.js"
import { isInterruptPending } from "./poll-locks.js"
import { STATFS_RECORD_BYTES, SYSINFO_RECORD_BYTES } from "./system-records.js"

/** `runtime_fs.fd_statfs`: the filesystem an open description lives on, as `fstatfs` reports. */
export function fdStatfs(state: WasiState, fd: number, buf: number, bufLen: number): number {
  if (bufLen >>> 0 !== STATFS_RECORD_BYTES) return EINVAL
  return withDescriptor(state.descriptors, fd, RIGHT_FD_FILESTAT_GET, (entry) =>
    copyRecord(state, buf, STATFS_RECORD_BYTES, descriptorStatfs(state, entry)),
  )
}

/** `runtime_fs.path_statfs`: the filesystem a path names, as `statfs` reports. */
export function pathStatfs(
  state: WasiState,
  fd: number,
  flags: number,
  ptr: number,
  len: number,
  buf: number,
  bufLen: number,
): number {
  flags >>>= 0
  if (bufLen >>> 0 !== STATFS_RECORD_BYTES) return EINVAL
  if ((flags & ~LOOKUP_SYMLINK_FOLLOW) !== 0) return EINVAL
  const name = readPathOperand(state, fd, ptr, len)
  return runInterruptibleImport(
    state.opts.signalDispatcher,
    () => {
      const res = withPathDir(state, fd, RIGHT_PATH_FILESTAT_GET, (target) =>
        copyRecord(state, buf, STATFS_RECORD_BYTES, statfsIn(state, target, name, flags)),
      )
      if (res === EINTR && isInterruptPending(state.opts)) {
        throw new RestartError(RestartClass.SYS)
      }
      return res
    },
    () => EINTR,
    { postEffect: false },
  )
}

/** `runtime_fs.sysinfo`: uptime, loads, memory and the task count, as Linux's `sysinfo`. */
export function sysinfo(state: WasiState, buf: number, bufLen: number): number {
  if (bufLen >>> 0 !== SYSINFO_RECORD_BYTES) return EINVAL
  return copyRecord(state, buf, SYSINFO_RECORD_BYTES, state.opts.fs.systemLoad?.() ?? ENOSYS)
}

function statfsIn(
  state: WasiState,
  { entry, handle, allowAbsolute }: PathDir,
  name: string,
  flags: number,
): Uint8Array | number {
  const fs = state.opts.fs
  if (!fs.statfsAt) return ENOSYS
  const follow = followsFinal(lookupFlags(flags), name)
  const record = fs.statfsAt(handle, name, follow, wasiRooted(state), allowAbsolute)
  if (record !== ENOENT && record !== EACCES) return record
  const named = resolveMissedPath(state, entry, name, follow, handle)
  if (typeof named === "number") return named
  if (named === undefined) return record
  return namedStatfs(state, named, follow) ?? record
}

/**
 * The record for a name only the runtime resolves, or `undefined` to keep the kernel's errno.
 * Runtime-made files and devices sit on no filesystem, so they answer `ENOSYS` as their
 * descriptors do. The kernel walk refuses descriptor magic links: a followed `/proc/self/fd/N`
 * reports the filesystem of the description it names, as on Linux.
 */
function namedStatfs(
  state: WasiState,
  named: DescriptorPath,
  follow: boolean,
): Uint8Array | number | undefined {
  if ("syntheticFile" in named || "device" in named) return ENOSYS
  if (!follow) return undefined
  if ("source" in named) {
    const source = state.descriptors.get(named.source)
    return source === undefined ? undefined : descriptorStatfs(state, source)
  }
  if (!("resolved" in named)) return undefined
  const node = named.resolved.node
  return node === undefined ? ENOENT : (state.opts.fs.statfs?.(node) ?? ENOSYS)
}

/** The record for the filesystem a descriptor's description lives on. */
function descriptorStatfs(state: WasiState, entry: Descriptor): Uint8Array | number {
  const handle = descriptorHandle(entry)
  if (handle === undefined) return ENOSYS
  return state.opts.fs.statfs?.(handle) ?? ENOSYS
}

function copyRecord(
  state: WasiState,
  buf: number,
  bytes: number,
  record: Uint8Array | number,
): number {
  if (typeof record === "number") return record
  buf >>>= 0
  const memory = state.memory.bytes()
  if (buf > memory.length || bytes > memory.length - buf) return EFAULT
  state.memory.range(buf, bytes).set(record)
  return SUCCESS
}
