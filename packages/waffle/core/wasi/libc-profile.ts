import { writeCwd } from "./cwd-writer.ts"
import { CwdRoute } from "./preview1-flags.ts"
// The libc profile's `runtime_fs` imports (docs/host-abi.md#libc-profile-imports). Only a guest
// linked with the profile imports them, so the bootstrap loads this module for that guest alone.
import type { FileStat } from "../filesystem.js"
import type { Descriptor, Resource } from "../descriptors.js"
import type { DescriptorPath } from "../fd-reopen.js"
import { directoryHandle } from "../descriptor-binding.js"
import { pathByteLength, writePathBytes } from "../path-bytes.js"
import {
  MEMFD_KNOWN_FLAGS,
  MEMFD_NAME_MAX,
  MEMFD_WASI_RIGHTS,
  MemfdFlag,
  MMAP_SHARED_PAGE_MASK,
} from "./memfd-seals.js"
import { ENODEV } from "../control/errno.js"
import { RestartClass, RestartError, runInterruptibleImport } from "../control/signal-restart.js"
import {
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_WRITE,
  RIGHT_PATH_FILESTAT_GET,
} from "../rights.js"
import type { Wasi } from "../wasi.js"
import {
  EACCES,
  EBADF,
  EFAULT,
  EINTR,
  EINVAL,
  ENOENT,
  ENOSYS,
  ENOTCAPABLE,
  ENOTDIR,
  ENOTSUP,
  ERANGE,
  EROFS,
  SUCCESS,
  followsFinal,
  lookupFlags,
  O_CLOEXEC,
  O_PATH,
  O_NOCTTY,
  O_WRITE,
  wasiReadPathname,
  readPathOperand,
  resolveRootAuthority,
  wasiRootNamespace,
  wasiRooted,
  type WasiState,
} from "./constants.js"
import {
  describesFifo,
  encodeFilestat,
  type FilestatRecord,
  type FilestatWriter,
  type StreamIdentity,
} from "./filestat.js"
import { openedDescriptor, withDescriptor } from "./descriptor-call.js"
import { pathOpen, resolveMissedPath, withPathDir, type PathDir } from "./paths.js"
import { isInterruptPending } from "./poll-locks.js"
import { semAttach, semDetach, semGetvalue, semPost, semWait } from "./semaphores.js"
import { fdStatfs, pathStatfs, sysinfo } from "./statistics.js"
import { NodeKinds } from "../node-kinds.js"

/** Extended filestat flag: the mode word carries the inode's permission bits. */
const FILESTAT_EXT_MODE = 1
/** Extended filestat flag: the uid and gid words carry the inode's owner. */
const FILESTAT_EXT_OWNER = 2
/** Extended filestat flag: the blocks word carries the inode's 512-byte block count. */
const FILESTAT_EXT_BLOCKS = 4
/** Extended filestat flag: a FIFO inode or a pipe, which no Preview 1 filetype names. */
const FILESTAT_EXT_FIFO = 8
/** Extended filestat flag: the rdev word carries a character device's number. */
const FILESTAT_EXT_RDEV = 16

const ACCESS_X_OK = 1
const ACCESS_W_OK = 2
const ACCESS_R_OK = 4
const MMAP_SHARED_REQUIRED_RIGHTS = RIGHT_FD_READ | RIGHT_FD_WRITE

/**
 * {@link encodeFilestat}, then flags, permission bits, owner uid/gid, 512-byte blocks, and a
 * character device's number.
 */
function encodeFilestatExt(
  write: FilestatWriter,
  ptr: number,
  node: FileStat | null,
  streamType: number,
  stream?: StreamIdentity,
): void {
  encodeFilestat(write, ptr, node, streamType, stream)
  const mode = node?.mode
  const owned = node?.uid !== undefined && node.gid !== undefined
  const blocks = node?.blocks
  const rdev = node ? node.rdev : stream?.rdev
  const flags =
    (mode === undefined ? 0 : FILESTAT_EXT_MODE) |
    (owned ? FILESTAT_EXT_OWNER : 0) |
    (blocks === undefined ? 0 : FILESTAT_EXT_BLOCKS) |
    (describesFifo(node, streamType) ? FILESTAT_EXT_FIFO : 0) |
    (rdev === undefined ? 0 : FILESTAT_EXT_RDEV)
  write.u32(ptr + 64, flags)
  write.u32(ptr + 68, (mode ?? 0) & 0o7777)
  write.u32(ptr + 72, owned ? node.uid! >>> 0 : 0)
  write.u32(ptr + 76, owned ? node.gid! >>> 0 : 0)
  write.u64(ptr + 80, blocks ?? 0n)
  write.u64(ptr + 88, rdev ?? 0n)
}

/** The 96-byte extended filestat: Preview 1 record, four u32 words, u64 blocks and u64 rdev. */
const EXTENDED_FILESTAT: FilestatRecord = { bytes: 96, encode: encodeFilestatExt }

/** A synthetic `/etc` file is a read-only regular file: `R_OK` and `F_OK` only. */
function syntheticFileAccessError(amode: number): number {
  if ((amode & ACCESS_W_OK) !== 0) return EROFS
  if ((amode & ACCESS_X_OK) !== 0) return EACCES
  return SUCCESS
}

function dirfdAccessRightsError(inheriting: bigint, amode: number, isDirectory: boolean): number {
  let required = 0n
  if ((amode & ACCESS_R_OK) !== 0) {
    required |= isDirectory ? RIGHT_FD_READDIR : RIGHT_FD_READ
  }
  if ((amode & ACCESS_W_OK) !== 0) {
    required |= RIGHT_FD_WRITE
  }
  return (inheriting & required) === required ? SUCCESS : EACCES
}

function pathAccess(
  state: WasiState,
  fd: number,
  ptr: number,
  len: number,
  amode: number,
  flags: number,
): number {
  amode >>>= 0
  flags >>>= 0
  const name = readPathOperand(state, fd, ptr, len)
  return runInterruptibleImport(
    state.opts.signalDispatcher,
    () => {
      const res = withPathDir(state, fd, RIGHT_PATH_FILESTAT_GET, (target) =>
        accessIn(state, target, name, amode, flags),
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

function accessIn(
  state: WasiState,
  { entry, handle, allowAbsolute }: PathDir,
  name: string,
  amode: number,
  flags: number,
): number {
  if ((amode & ~7) !== 0 || (flags & ~1) !== 0) return EINVAL
  const access = state.opts.fs.access
  if (!access) return ENOSYS
  const follow = followsFinal(lookupFlags(flags), name)
  const result = access.call(
    state.opts.fs,
    handle,
    name,
    amode,
    follow,
    wasiRooted(state),
    allowAbsolute,
  )
  if (result.errno === SUCCESS) {
    return dirfdAccessRightsError(entry.rightsInheriting, amode, result.isDirectory === true)
  }
  // The kernel walk refuses descriptor magic links, so a miss or a refusal may be a descriptor,
  // device or synthetic file name, which the one classifier open uses decides.
  if (result.errno !== ENOENT && result.errno !== EACCES) return result.errno
  const named = resolveMissedPath(state, entry, name, follow, handle)
  if (typeof named === "number") return named
  const checked = named === undefined ? undefined : namedAccess(state, named, amode, follow)
  if (checked === undefined) return result.errno
  if (checked.errno !== SUCCESS) return checked.errno
  return dirfdAccessRightsError(entry.rightsInheriting, amode, checked.isDirectory)
}

interface AccessAnswer {
  readonly errno: number
  readonly isDirectory: boolean
}

/** `access` of a name the classifier found; undefined keeps the kernel walk's answer. */
function namedAccess(
  state: WasiState,
  named: DescriptorPath,
  amode: number,
  follow: boolean,
): AccessAnswer | undefined {
  if ("syntheticFile" in named)
    return { errno: syntheticFileAccessError(amode), isDirectory: false }
  if ("device" in named) return { errno: ownEndpointAccessError(amode), isDirectory: false }
  // A name not followed is the link itself, which the kernel walk already answered.
  if (!("source" in named) || !follow) return undefined
  const source = state.descriptors.get(named.source)
  if (!source) return { errno: ENOENT, isDirectory: false }
  return descriptorAccess(state, source.resource, amode)
}

/**
 * As Linux's `access("/proc/self/fd/N")`: the permission N's inode grants, not N's access mode. A
 * path-only N names an inode as an open one does.
 */
function descriptorAccess(state: WasiState, resource: Resource, amode: number): AccessAnswer {
  const fs = state.opts.fs
  const directory = directoryHandle(resource)
  if (directory !== undefined) {
    return { errno: fs.accessInode?.(directory, amode) ?? ENOSYS, isDirectory: true }
  }
  if (resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.PATH) {
    return { errno: ownEndpointAccessError(amode), isDirectory: false }
  }
  return { errno: fs.accessInode?.(resource.handle, amode) ?? ENOSYS, isDirectory: false }
}

/** A pipe, socket, terminal or the null device: the caller's own, mode `0600`, as `fstat` says. */
function ownEndpointAccessError(amode: number): number {
  return (amode & ACCESS_X_OK) !== 0 ? EACCES : SUCCESS
}

/** The process grant that authorizes a working-directory change, or `ENOTCAPABLE`. */
function cwdRootAuthority(state: WasiState): Descriptor | number {
  const root = resolveRootAuthority(state)
  if (!root) return ENOTCAPABLE
  return (root.rightsBase & RIGHT_PATH_FILESTAT_GET) !== 0n ? root : ENOTCAPABLE
}

function cwdChdir(state: WasiState, ptr: number, len: number): number {
  const chdir = state.opts.fs.chdir
  const root = cwdRootAuthority(state)
  if (typeof root === "number") return root
  if (!chdir) return ENOTCAPABLE
  const name = wasiReadPathname(state, ptr, len)
  // The kernel checks the grant again when it swaps the retained directory.
  return state.descriptors.withGrantRight(root, RIGHT_PATH_FILESTAT_GET, () =>
    chdir.call(state.opts.fs, name),
  )
}

function cwdFchdir(state: WasiState, fd: number): number {
  const fchdir = state.opts.fs.fchdir
  const entry = state.descriptors.get(fd >>> 0)
  if (!entry) return EBADF
  // A path-only directory changes directory too; the kernel checks search permission.
  const handle = directoryHandle(entry.resource)
  if (handle === undefined) return ENOTDIR
  const root = cwdRootAuthority(state)
  if (typeof root === "number") return root
  if (!fchdir) return ENOTCAPABLE
  return state.descriptors.withGrantRights(
    [
      { entry: root, right: RIGHT_PATH_FILESTAT_GET },
      { entry, right: RIGHT_PATH_FILESTAT_GET },
    ],
    () => fchdir.call(state.opts.fs, handle),
  )
}

function cwdGetcwd(state: WasiState, buf: number, capacity: number, used: number): number {
  const getcwd = state.opts.fs.getcwd
  if (!getcwd) return ENOSYS
  return writeCwd(state.memory, () => getcwd.call(state.opts.fs), buf, capacity, used)
}

function runtimeMemfdCreate(
  state: WasiState,
  namePtr: number,
  nameLen: number,
  flags: number,
  outFdPtr: number,
): number {
  const memfdCreate = state.opts.fs.memfdCreate
  if (!memfdCreate) return ENOSYS
  namePtr >>>= 0
  nameLen >>>= 0
  flags >>>= 0
  outFdPtr >>>= 0
  if (
    (flags & ~MEMFD_KNOWN_FLAGS) !== 0 ||
    ((flags & MemfdFlag.EXEC) !== 0 && (flags & MemfdFlag.NOEXEC_SEAL) !== 0) ||
    nameLen > MEMFD_NAME_MAX
  ) {
    return EINVAL
  }
  const mem = state.memory.bytes()
  if (namePtr + nameLen > mem.length || outFdPtr + Uint32Array.BYTES_PER_ELEMENT > mem.length) {
    return EFAULT
  }
  const nameCopy = new Uint8Array(mem.subarray(namePtr, namePtr + nameLen))
  if (nameCopy.includes(0)) return EINVAL
  if ((flags & MemfdFlag.HUGETLB) !== 0) return ENOSYS
  const handle = memfdCreate.call(state.opts.fs, nameCopy, flags, MEMFD_WASI_RIGHTS)
  if (typeof handle === "object") return handle.error
  const cloexec = (flags & MemfdFlag.CLOEXEC) !== 0
  const fd = state.descriptors.openGranted(
    { kind: NodeKinds.FILE, handle, append: false, fdflags: 0 },
    { base: MEMFD_WASI_RIGHTS, inheriting: 0n, cloexec },
    () => state.opts.fs.release(handle),
  )
  if (fd < 0) {
    state.opts.fs.release(handle)
    return -fd
  }
  state.memory.view().setUint32(outFdPtr, fd >>> 0, true)
  return SUCCESS
}

function runtimeFdGetSeals(state: WasiState, fd: number, outSealsPtr: number): number {
  const fdGetSeals = state.opts.fs.fdGetSeals
  if (!fdGetSeals) return ENOSYS
  outSealsPtr >>>= 0
  if (outSealsPtr + Uint32Array.BYTES_PER_ELEMENT > state.memory.bytes().length) return EFAULT
  const entry = openedDescriptor(state.descriptors, fd >>> 0)
  if (!entry) return EBADF
  if (entry.resource.kind !== NodeKinds.FILE) return EINVAL
  const result = fdGetSeals.call(state.opts.fs, entry.resource.handle)
  if (typeof result === "object") return result.error
  state.memory.view().setUint32(outSealsPtr, result >>> 0, true)
  return SUCCESS
}

function runtimeFdAddSeals(state: WasiState, fd: number, seals: number): number {
  const fdAddSeals = state.opts.fs.fdAddSeals
  if (!fdAddSeals) return ENOSYS
  const entry = openedDescriptor(state.descriptors, fd >>> 0)
  if (!entry) return EBADF
  if (entry.resource.kind !== NodeKinds.FILE) return EINVAL
  return fdAddSeals.call(state.opts.fs, entry.resource.handle, seals >>> 0)
}

function runtimeMmapSharedAttach(
  state: WasiState,
  fd: number,
  addr: number,
  length: number,
  offset: bigint,
  outIdPtr: number,
): number {
  const attach = state.opts.fs.mmapSharedAttach
  if (!attach) return ENOSYS
  addr >>>= 0
  length >>>= 0
  outIdPtr >>>= 0
  const memLen = state.memory.bytes().length
  if (outIdPtr + Uint32Array.BYTES_PER_ELEMENT > memLen) return EFAULT
  if (offset !== 0n || length === 0) return EINVAL
  if ((addr & MMAP_SHARED_PAGE_MASK) !== 0 || (length & MMAP_SHARED_PAGE_MASK) !== 0) return EINVAL
  if (addr + length > memLen) return EINVAL
  const entry = openedDescriptor(state.descriptors, fd >>> 0)
  if (!entry) return EBADF
  if (entry.resource.kind !== NodeKinds.FILE) return ENODEV
  if ((entry.rightsBase & MMAP_SHARED_REQUIRED_RIGHTS) !== MMAP_SHARED_REQUIRED_RIGHTS) {
    return EACCES
  }
  const result = attach.call(state.opts.fs, entry.resource.handle, addr, length, offset)
  if (typeof result === "object") return result.error
  state.memory.view().setUint32(outIdPtr, result >>> 0, true)
  return SUCCESS
}

function runtimeMmapSharedDetach(state: WasiState, mappingId: number): number {
  const detach = state.opts.fs.mmapSharedDetach
  if (!detach) return ENOSYS
  return detach.call(state.opts.fs, mappingId >>> 0)
}

/** Serve the libc profile's imports from `wasi`. */
export function installLibcProfile(wasi: Wasi, inherited?: boolean): void {
  const state = wasi.state
  const fs = state.opts.fs
  if (!fs.getcwd) throw new TypeError("libc profile requires getcwd")
  const rooted = inherited ?? wasiRootNamespace(state, true)
  if (state.rootedSnapshot !== undefined && state.rootedSnapshot !== rooted)
    throw new TypeError("conflicting image cwd route")
  if (rooted && (!fs.isRootDirectory || fs.cwdHandle === undefined || !fs.chdir || !fs.fchdir))
    throw new TypeError("incomplete kernel cwd adapter")
  if (rooted && inherited === undefined) state.descriptors.admitRootAuthority()
  if (inherited === true && !state.descriptors.readRootGrant())
    throw new TypeError("missing inherited root grant")
  state.profiledRoot = rooted
  state.rootedSnapshot = rooted
  const route = rooted ? CwdRoute.KERNEL : CwdRoute.PREOPENS
  // `fstat` names the inode, so a path-only descriptor answers it too.
  const fdFilestatExt = (fd: number, ptr: number) =>
    withDescriptor(state.descriptors, fd, RIGHT_FD_FILESTAT_GET, (entry) =>
      wasi.fdFilestat(entry, ptr, EXTENDED_FILESTAT),
    )
  wasi.extendFilesystem({
    path_filestat_ext: (
      fd: number,
      flags: number,
      ptr: number,
      len: number,
      buf: number,
      bufLen: number,
    ) => {
      if (bufLen >>> 0 !== EXTENDED_FILESTAT.bytes) return EINVAL
      return wasi.pathFilestat(fd, flags, ptr, len, buf, EXTENDED_FILESTAT)
    },
    fd_filestat_ext: (fd: number, ptr: number, bufLen: number) => {
      if (bufLen >>> 0 !== EXTENDED_FILESTAT.bytes) return EINVAL
      return fdFilestatExt(fd, ptr)
    },
    path_access: pathAccess.bind(null, state),
    path_open_mode: (
      fd: number,
      dirflags: number,
      ptr: number,
      len: number,
      oflags: number,
      rightsBase: bigint,
      rightsInheriting: bigint,
      fdflags: number,
      mode: number,
      fdOut: number,
    ) =>
      pathOpen(
        state,
        fd,
        dirflags,
        ptr,
        len,
        oflags,
        rightsBase,
        rightsInheriting,
        fdflags,
        fdOut,
        (mode >>> 0) & 0o7777,
        undefined,
        O_NOCTTY | O_WRITE | O_CLOEXEC | O_PATH,
      ),
    path_create_directory_mode: (fd: number, ptr: number, len: number, mode: number) =>
      wasi.createDirectory(fd, ptr, len, (mode >>> 0) & 0o7777),
    path_mkfifo: (fd: number, ptr: number, len: number, mode: number) =>
      wasi.createFifo(fd, ptr, len, (mode >>> 0) & 0o7777),
    path_truncate: (fd: number, ptr: number, len: number, size: bigint) =>
      wasi.truncatePath(fd, ptr, len, BigInt.asIntN(64, size)),
    nprocessors: (out: number) => {
      out >>>= 0
      if (out + Uint32Array.BYTES_PER_ELEMENT > state.memory.bytes().length) return EFAULT
      const info = fs.systemInfo?.() ?? ENOSYS
      if (typeof info === "number") return info
      state.memory.view().setUint32(out, info.cpus, true)
      return SUCCESS
    },
    fd_statfs: fdStatfs.bind(null, state),
    path_statfs: pathStatfs.bind(null, state),
    sysinfo: sysinfo.bind(null, state),
    uname_release: (buf: number, capacity: number) => {
      buf >>>= 0
      capacity >>>= 0
      if (buf + capacity > state.memory.bytes().length) return EFAULT
      const info = fs.systemInfo?.() ?? ENOSYS
      if (typeof info === "number") return info
      const length = pathByteLength(info.release)
      if (capacity <= length) return ERANGE
      const output = state.memory.range(buf, length + 1)
      writePathBytes(info.release, output)
      output[length] = 0
      return SUCCESS
    },
    umask: (mask: number, previousOut: number) => {
      if (!fs.umask) return ENOTSUP
      previousOut >>>= 0
      if (previousOut + 4 > state.memory.bytes().length) return EFAULT
      state.memory.view().setUint32(previousOut, fs.umask((mask >>> 0) & 0o777), true)
      return SUCCESS
    },
    cwd_route: () => route,
    chdir: cwdChdir.bind(null, state),
    fchdir: cwdFchdir.bind(null, state),
    getcwd: cwdGetcwd.bind(null, state),
    memfd_create: runtimeMemfdCreate.bind(null, state),
    fd_get_seals: runtimeFdGetSeals.bind(null, state),
    fd_add_seals: runtimeFdAddSeals.bind(null, state),
    mmap_shared_attach: runtimeMmapSharedAttach.bind(null, state),
    mmap_shared_detach: runtimeMmapSharedDetach.bind(null, state),
    sem_attach: semAttach.bind(null, state),
    sem_detach: semDetach.bind(null, state),
    sem_wait: semWait.bind(null, state),
    sem_post: semPost.bind(null, state),
    sem_getvalue: semGetvalue.bind(null, state),
    sync: () => (fs.syncAll ? fs.syncAll() : ENOSYS),
  })
}
