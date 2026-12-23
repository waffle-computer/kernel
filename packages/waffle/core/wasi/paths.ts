import { EINTR, ELOOP, ENXIO, EROFS } from "../control/errno.js"
import {
  finalLinkErrno,
  type OpenIntent,
  refusesDirectoryOpen,
  slashedCreateErrno,
  unfollowedLinkErrno,
} from "../control/open-rules.js"
import { type Descriptor, type Stream } from "../descriptors.js"
import { directoryHandle } from "../descriptor-binding.js"
import { createNullDevice, createSyntheticFile } from "../devices.js"
import { descriptorFlagError, FDFLAG_NONBLOCK } from "../fd-flags.js"
import {
  openInode,
  reopenDescriptor,
  resolveDescriptorPath,
  retainIntent,
  type DescriptorPath,
} from "../fd-reopen.js"
import {
  ROOT_HANDLE,
  FilesystemError,
  InterruptedDownload,
  permissionsFor,
  TtyDeviceKind,
  type CooperativePath,
  type FileHandle,
  type FileStat,
  type PathOnlyOpen,
  type ResolvedPath,
  type TtyDeviceIdentity,
  type WasiOpenRequest,
} from "../filesystem.js"
import { RestartClass, RestartError, runInterruptibleImport } from "../control/signal-restart.js"
import { isInterruptPending, wasiWaitControl } from "./poll-locks.js"
import { capturedCooperativePath, resolvePath } from "../embedder-paths.js"
import { pathByteLength, writePathBytes } from "../path-bytes.js"
import {
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_PATH_CREATE_FILE,
  RIGHT_PATH_FILESTAT_GET,
  RIGHT_PATH_FILESTAT_SET_MODE,
  RIGHT_PATH_FILESTAT_SET_SIZE,
  RIGHT_PATH_OPEN,
  RIGHTS_PATH_ONLY,
} from "../rights.js"
import {
  EACCES,
  EBADF,
  EEXIST,
  EFAULT,
  EINVAL,
  EISDIR,
  ENOBUFS,
  ENOENT,
  ENOSYS,
  ENOTCAPABLE,
  ENOTDIR,
  ENOTSUP,
  followsFinal,
  guestPathname,
  LOOKUP_SYMLINK_FOLLOW,
  lookupFlags,
  O_CLOEXEC,
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
  O_NOCTTY,
  O_PATH,
  O_WRITE,
  O_TRUNC,
  PREVIEW1_OFLAGS,
  PROBE_KINDS,
  probePathnames,
  RIGHTS_TTY,
  SUCCESS,
  WASI_AT_FDCWD,
  wasiMachineId,
  readPathOperand,
  checkPathOperand,
  wasiRooted,
  resolveRootAuthority,
  reopenRoot,
  wasiWriteResult,
  type TtySlaveDeviceIdentity,
  type WasiState,
} from "./constants.js"
import { NodeKinds } from "../node-kinds.js"
import { CooperativeOpenRecord, PathPermissionsRecord } from "./layout.js"
import { OpenAccess } from "../open-access.js"
import { SyntheticKind, SyntheticName } from "../synthetic-names.js"
import {
  SyntheticDirectory,
  syntheticFileText,
  type SyntheticFileName,
} from "../synthetic-files.js"

/** Pair the retained cwd with the process grant for `WASI_AT_FDCWD`. */
export function resolvePathDir(
  state: WasiState,
  fd: number,
):
  | { readonly entry: Descriptor; readonly handle: FileHandle; readonly allowAbsolute: boolean }
  | number {
  const ufd = fd >>> 0
  if (ufd === WASI_AT_FDCWD) {
    const cwdHandle = state.opts.fs.cwdHandle
    if (cwdHandle === undefined) return EBADF
    const root = resolveRootAuthority(state)
    if (!root) return EBADF
    return { entry: root, handle: cwdHandle, allowAbsolute: true }
  }
  const entry = state.descriptors.get(ufd)
  if (!entry) return EBADF
  const handle = directoryHandle(entry.resource)
  if (handle === undefined) return ENOTDIR
  return { entry, handle, allowAbsolute: false }
}

const TRAILING_SLASHES = /\/+$/

/** `name` without its trailing slashes ("" for "/"), or undefined when it does not end in one. */
function withoutTrailingSlashes(name: string): string | undefined {
  return name.endsWith("/") ? name.replace(TRAILING_SLASHES, "") : undefined
}

/**
 * The target of a call that creates the final component of `name` (mkdir, mkfifo, symlink, the
 * new name of link), from its lookup `resolved`. As Linux's `filename_create` reports it, an
 * existing final entry is EEXIST. When `name` ends in '/', the lookup follows a final symlink and
 * needs a directory, so it can fail (ENOTDIR, ELOOP, or ENOENT or EACCES past a link) or find
 * nothing for an entry that exists; the bare name is looked up again without following. An error
 * naming a parent stays, because that second lookup walks the same parents.
 */
export function createTarget(
  state: WasiState,
  { handle, allowAbsolute }: PathDir,
  name: string,
  resolved: ResolvedPath | number,
): ResolvedPath | number {
  if (typeof resolved !== "number" && resolved.node !== undefined) return EEXIST
  const bare = withoutTrailingSlashes(name)
  if (bare === undefined) return resolved
  if (bare === "") return EEXIST
  const found = resolvePath(
    state.opts.fs,
    handle,
    bare,
    false,
    wasiRooted(state),
    false,
    allowAbsolute,
  )
  if (typeof found === "number") return found
  return found.node === undefined ? resolved : EEXIST
}

/** A WASI directory descriptor a path operation runs relative to, with the handle it resolves from. */
export type PathDir = Exclude<ReturnType<typeof resolvePathDir>, number>

/**
 * Run `op` on directory `fd` once its binding holds WASI `right`, with the kernel requests `op`
 * makes authorized under `right` on the directory's slot (the process grant for `AT_FDCWD`).
 */
export function withPathDir(
  state: WasiState,
  fd: number,
  right: bigint,
  op: (target: PathDir) => number,
): number {
  const target = resolvePathDir(state, fd)
  if (typeof target === "number") return target
  if ((target.entry.rightsBase & right) !== right) return ENOTCAPABLE
  return state.descriptors.withGrantRight(target.entry, right, () => op(target))
}

/**
 * The virtual entry a path that found nothing names, as `path_open` resolves it: a synthetic
 * `/etc` file, `/dev/null`, a terminal device or a descriptor name such as `/dev/fd/N`.
 */
export function resolveMissedPath(
  state: WasiState,
  entry: Descriptor,
  path: string,
  follow: boolean,
  startHandle?: FileHandle,
): DescriptorPath | number | undefined {
  return resolveDescriptorPath(
    state.descriptors,
    state.opts.fs,
    entry,
    path,
    follow ? "follow" : "nofollow",
    wasiRooted(state),
    wasiMachineId(state) !== undefined,
    startHandle,
  )
}

/** The synthetic `/etc` file (core/synthetic-files.ts) a path that found nothing names. */
function resolveSyntheticFile(
  state: WasiState,
  entry: Descriptor,
  path: string,
  follow: boolean,
  startHandle?: FileHandle,
): SyntheticFileName | number | undefined {
  const alias = resolveMissedPath(state, entry, path, follow, startHandle)
  if (typeof alias === "number") {
    if (alias === EINTR && isInterruptPending(state.opts)) throw new RestartError(RestartClass.SYS)
    return alias
  }
  if (alias !== undefined && "syntheticFile" in alias) return alias.syntheticFile
  return undefined
}

/** The synthetic file's path as `realpath` reports it relative to `handle`. */
function relativeSyntheticPath(
  state: WasiState,
  handle: FileHandle,
  file: SyntheticFileName,
): string {
  const fromRoot = `${SyntheticDirectory.NAME}/${file}`
  if (handle === state.literalRoot) return fromRoot
  const fs = state.opts.fs
  return fs.isRootDirectory?.(handle) ? fromRoot : file
}

const TTY_OPEN_NONBLOCK = 2
const TTY_OPEN_NOCTTY = 4
const TTY_OPEN_RDONLY = 8
const TTY_OPEN_WRONLY = 16

function ttyOpenAccessMode(base: bigint): { readonly amode: number; readonly accessFlags: number } {
  const wantRead = (base & RIGHT_FD_READ) !== 0n
  const wantWrite = (base & RIGHT_FD_WRITE) !== 0n
  if (wantRead && wantWrite) return { amode: 6, accessFlags: 0 }
  if (wantWrite) return { amode: 2, accessFlags: TTY_OPEN_WRONLY }
  return { amode: 4, accessFlags: TTY_OPEN_RDONLY }
}

/**
 * Single device-open boundary for devfs TTY identities (`ptmx`, `tty`, `pts`).
 * Ordinary Preview 1 `path_open`, `runtime_fs.path_open_mode`, and `runtime_fs.path_open_cooperative`
 * all converge here with zero VFS file handle retained.
 */
function openTtyDevice(
  state: WasiState,
  handle: FileHandle,
  name: string,
  follow: boolean,
  device: TtyDeviceIdentity,
  oflags: number,
  fdflags: number,
  grant: WasiOpenRequest,
  out: number,
  trailingSlash: boolean,
  noctty: boolean,
): number {
  out >>>= 0
  if (out + 4 > state.memory.bytes().length) return EFAULT
  if (trailingSlash || (oflags & O_DIRECTORY) !== 0) return ENOTDIR
  if ((oflags & O_CREAT) !== 0 && (oflags & O_EXCL) !== 0) return EEXIST
  if ((oflags & ~PREVIEW1_OFLAGS) !== 0) return EINVAL
  const devices = state.ttyDevices
  if (!devices) return ENOSYS
  const { amode, accessFlags } = ttyOpenAccessMode(grant.base)
  const access = state.opts.fs.access
  if (access) {
    const checked = access.call(
      state.opts.fs,
      handle,
      name,
      amode,
      follow,
      wasiRooted(state),
      grant.authority === ROOT_HANDLE,
    )
    if (checked.errno !== SUCCESS) return checked.errno
  }
  // Defer controlling-terminal acquisition until descriptor install and guest fdOut write succeed.
  const openFlags =
    ((fdflags & FDFLAG_NONBLOCK) !== 0 ? TTY_OPEN_NONBLOCK : 0) | TTY_OPEN_NOCTTY | accessFlags
  const opened = devices.open(device, openFlags)
  if (typeof opened === "number") return opened
  let fd: number | undefined
  try {
    if (fdflags !== 0) opened.fdflags = (opened.fdflags ?? 0) | fdflags
    fd = state.descriptors.openGranted(opened, {
      base: grant.base & RIGHTS_TTY,
      inheriting: 0n,
      cloexec: grant.cloexec === true,
    })
    if (fd < 0) {
      opened.close?.()
      return -fd
    }
    if (out + 4 > state.memory.bytes().length) {
      state.descriptors.close(fd)
      return EFAULT
    }
    state.memory.view().setUint32(out, fd, true)
    if (device.kind === TtyDeviceKind.PTS && !noctty) opened.acquireControllingTty?.()
    return SUCCESS
  } catch (error) {
    if (fd !== undefined && fd >= 0) state.descriptors.close(fd)
    else opened.close?.()
    throw error
  }
}

function openDevice(
  state: WasiState,
  fdflags: number,
  grant: WasiOpenRequest,
  oflags: number,
  out: number,
): number {
  if ((out >>> 0) + 4 > state.memory.bytes().length) return EFAULT
  if (oflags & O_DIRECTORY) return ENOTDIR
  if (oflags & O_CREAT && oflags & O_EXCL) return EEXIST
  if (oflags & ~PREVIEW1_OFLAGS) return EINVAL
  return wasiWriteResult(
    state,
    state.descriptors.openGranted(createNullDevice(fdflags), grant),
    out >>> 0,
  )
}

function openSyntheticFile(
  state: WasiState,
  file: SyntheticFileName,
  fdflags: number,
  grant: WasiOpenRequest,
  oflags: number,
  out: number,
): number {
  if ((out >>> 0) + 4 > state.memory.bytes().length) return EFAULT
  if (oflags & O_DIRECTORY) return ENOTDIR
  if (oflags & O_CREAT && oflags & O_EXCL) return EEXIST
  if (oflags & ~PREVIEW1_OFLAGS) return EINVAL
  if ((oflags & O_TRUNC) !== 0 || (grant.base & RIGHT_FD_WRITE) !== 0n) return EACCES
  const text = syntheticFileText(file, wasiMachineId(state))
  if (text === undefined) return ENOENT
  return wasiWriteResult(
    state,
    state.descriptors.openGranted(createSyntheticFile(file, text, fdflags), grant),
    out >>> 0,
  )
}

export function reopenFd(
  state: WasiState,
  source: number,
  oflags: number,
  fdflags: number,
  base: bigint,
  inheriting: bigint,
  out: number,
  intersectCapabilities = false,
  cloexec = false,
): number {
  if ((out >>> 0) + 4 > state.memory.bytes().length) return 21
  const result = reopenDescriptor(
    state.descriptors,
    state.opts.fs,
    source,
    oflags,
    fdflags,
    base,
    inheriting,
    intersectCapabilities,
    cloexec,
    () => reopenRoot(state),
  )
  return wasiWriteResult(state, result, out >>> 0)
}

/** Endpoint installation uses the enclosing grant scope, including the rights
 * requested before a device or alias limits its final grant. */
function withOpenRights(
  state: WasiState,
  entry: Descriptor,
  flags: number,
  requested: bigint,
  run: () => number,
) {
  let right = RIGHT_PATH_OPEN
  if (flags & O_CREAT) right |= RIGHT_PATH_CREATE_FILE
  if (flags & O_TRUNC) right |= RIGHT_PATH_FILESTAT_SET_SIZE
  return state.descriptors.withGrantRights(
    [
      { entry, right },
      { entry, right: requested, inheriting: true },
    ],
    run,
  )
}

export function reopenAlias(
  state: WasiState,
  fd: number,
  oflags: number,
  fdflags: number,
  base: bigint,
  out: number,
): number {
  const root = resolveRootAuthority(state)
  if (!root || !(root.rightsBase & RIGHT_PATH_OPEN)) return ENOTCAPABLE
  if (oflags & (O_CREAT | O_EXCL)) return EINVAL
  base = BigInt.asUintN(64, base)
  if ((base & root.rightsInheriting) !== base) return ENOTCAPABLE
  if (oflags & O_TRUNC && !(root.rightsBase & RIGHT_PATH_FILESTAT_SET_SIZE)) return ENOTCAPABLE
  return withOpenRights(state, root, oflags, base, () =>
    reopenFd(state, fd >>> 0, oflags, fdflags, base, 0n, out, true),
  )
}

/** runtime_fs.path_realpath: realpath(3) of `path` from `fd` in one filesystem request. Writes
 * the result's byte length to `used`; a result longer than `capacity` is ENOBUFS, with
 * nothing written to `buf`. See docs/host-abi.md. */
export function pathRealpath(
  state: WasiState,
  fd: number,
  ptr: number,
  len: number,
  buf: number,
  capacity: number,
  used: number,
): number {
  ptr >>>= 0
  len >>>= 0
  buf >>>= 0
  capacity >>>= 0
  used >>>= 0
  const bytes = state.memory.bytes()
  if (ptr + len > bytes.length || buf + capacity > bytes.length || used + 4 > bytes.length)
    return EFAULT
  // Either result would clobber the other.
  if (capacity > 0 && buf < used + 4 && used < buf + capacity) return EINVAL
  const path = guestPathname(bytes, ptr, len)
  checkPathOperand(state, fd, path)
  return withPathDir(state, fd, RIGHT_PATH_FILESTAT_GET, (target) =>
    realpathIn(state, target, path, buf, capacity, used),
  )
}

function realpathIn(
  state: WasiState,
  { entry, handle, allowAbsolute }: PathDir,
  path: string,
  buf: number,
  capacity: number,
  used: number,
): number {
  const rooted = wasiRooted(state)
  let real = state.opts.fs.realpath(handle, path, rooted, allowAbsolute)
  if (real === ENOENT) {
    const file = resolveSyntheticFile(state, entry, path, true, handle)
    if (typeof file === "number") return file
    if (file !== undefined)
      real = rooted
        ? `${SyntheticDirectory.PATH}/${file}`
        : relativeSyntheticPath(state, handle, file)
  }
  if (typeof real === "number") return real
  const length = pathByteLength(real)
  // Reacquire after the service round trip; another thread may have grown shared memory.
  state.memory.view().setUint32(used, length, true)
  if (length > capacity) return ENOBUFS
  writePathBytes(real, state.memory.range(buf, length))
  return SUCCESS
}

/** runtime_fs.path_probe: the index of the first NUL-terminated pathname in `ptr..ptr+len`
 * that names a regular file (`kind` 1) or a directory (`kind` 2), each looked up from `fd` as
 * path_filestat_get with the follow flag does, in one filesystem request. Writes the index, or
 * 0xffffffff when none matches, to the u32 at `found`. See docs/host-abi.md. */
export function pathProbe(
  state: WasiState,
  fd: number,
  ptr: number,
  len: number,
  kind: number,
  found: number,
): number {
  ptr >>>= 0
  len >>>= 0
  found >>>= 0
  const bytes = state.memory.bytes()
  if (ptr + len > bytes.length || found + 4 > bytes.length) return EFAULT
  const wanted = PROBE_KINDS[kind >>> 0]
  if (wanted === undefined) return EINVAL
  const paths = probePathnames(bytes.subarray(ptr, ptr + len))
  if (paths === undefined) return EINVAL
  for (const name of paths) checkPathOperand(state, fd, name)
  return runInterruptibleImport(
    state.opts.signalDispatcher,
    () =>
      withPathDir(state, fd, RIGHT_PATH_FILESTAT_GET, ({ handle, allowAbsolute }) => {
        try {
          const index = state.opts.fs.probe(handle, paths, wanted, wasiRooted(state), allowAbsolute)
          // Reacquire after the service round trip; another thread may have grown shared memory.
          state.memory.view().setUint32(found, index < 0 ? 0xffffffff : index, true)
          return SUCCESS
        } catch (error) {
          if (interruptedOpen(state, error)) throw new RestartError(RestartClass.SYS)
          throw error
        }
      }),
    () => EINTR,
    { postEffect: false },
  )
}

export function pathPermissions(
  state: WasiState,
  fd: number,
  ptr: number,
  len: number,
  flags: number,
  out: number,
): number {
  if (flags & ~1) return ENOTSUP
  const bytes = state.memory.bytes()
  ptr >>>= 0
  len >>>= 0
  out >>>= 0
  if (ptr + len > bytes.length || out + PathPermissionsRecord.Bytes > bytes.length) return 21
  const path = guestPathname(bytes, ptr, len)
  if (!path) return EINVAL
  checkPathOperand(state, fd, path)
  const follow = followsFinal(lookupFlags(flags), path)
  return withPathDir(state, fd, RIGHT_PATH_FILESTAT_GET, (target) =>
    permissionsIn(state, target, path, follow, out),
  )
}

function permissionsIn(
  state: WasiState,
  { entry, handle, allowAbsolute }: PathDir,
  path: string,
  follow: boolean,
  out: number,
): number {
  const resolved = resolvePath(
    state.opts.fs,
    handle,
    path,
    follow,
    wasiRooted(state),
    false,
    allowAbsolute,
  )
  let result =
    typeof resolved !== "number" && resolved.node !== undefined
      ? state.opts.fs.permissions?.(resolved.node)
      : undefined
  if (typeof resolved === "number" || resolved.node === undefined) {
    if (typeof resolved === "number" && resolved !== ENOENT) return resolved
    const file = resolveSyntheticFile(state, entry, path, follow, handle)
    if (typeof file === "number") return file
    if (file === undefined) return ENOENT
    result = permissionsFor("file", 0o444)
  }
  if (!result) return ENOTSUP
  const view = state.memory.view()
  view.setUint32(out, result.mode, true)
  view.setUint32(out + PathPermissionsRecord.ModeSupported, result.modeSupported, true)
  view.setUint32(out + PathPermissionsRecord.Access, result.access, true)
  view.setUint32(out + PathPermissionsRecord.AccessSupported, result.accessSupported, true)
  return SUCCESS
}

export function pathSetMode(
  state: WasiState,
  fd: number,
  ptr: number,
  len: number,
  flags: number,
  mode: number,
): number {
  if (flags & ~1) return ENOTSUP
  const path = readPathOperand(state, fd, ptr, len)
  return withPathDir(state, fd, RIGHT_PATH_FILESTAT_SET_MODE, (target) =>
    setModeIn(state, target, path, flags, mode),
  )
}

function setModeIn(
  state: WasiState,
  { handle: dirHandle, allowAbsolute }: PathDir,
  path: string,
  flags: number,
  mode: number,
): number {
  if (!path) return EINVAL
  const follow = followsFinal(lookupFlags(flags), path)
  const fs = state.opts.fs
  const resolved = resolvePath(fs, dirHandle, path, follow, wasiRooted(state), false, allowAbsolute)
  if (typeof resolved === "number") return resolved
  const handle = resolved.node
  if (handle === undefined) return ENOENT
  const stat = fs.stat(handle)
  // As on Linux, only a symlink, reached with AT_SYMLINK_NOFOLLOW, keeps its mode.
  if (stat.kind === NodeKinds.SYMLINK) return ENOTSUP
  const device = stat.ttyDevice
  if (isSlaveDevice(device)) return state.ttyDevices?.setMode(device, mode >>> 0) ?? ENOSYS
  return fs.setMode?.(handle, mode >>> 0) ?? ENOTSUP
}

/** A slave's mode belongs to the terminal owner, whether `/dev/pts/N` or `/dev/console` names it. */
function isSlaveDevice(device: TtyDeviceIdentity | undefined): device is TtySlaveDeviceIdentity {
  return device?.kind === TtyDeviceKind.PTS || device?.kind === TtyDeviceKind.CONSOLE
}

/**
 * `fchmod` of a terminal descriptor. A pseudoterminal slave's mode belongs to the terminal owner;
 * any other terminal is a node of the read-only devfs, as its path is.
 */
export function setTerminalMode(state: WasiState, terminal: Stream, mode: number): number {
  const device = terminal.stat?.().ttyDevice
  if (!isSlaveDevice(device)) return EROFS
  return state.ttyDevices?.setMode(device, mode >>> 0) ?? ENOSYS
}

export function pathOpenCooperative(
  state: WasiState,
  fd: number,
  dirflags: number,
  ptr: number,
  len: number,
  oflags: number,
  rightsBase: bigint,
  rightsInheriting: bigint,
  fdflags: number,
  expected: bigint,
  out: number,
): number {
  if (
    expected < -1n ||
    expected > 0xffff_ffffn ||
    dirflags & ~LOOKUP_SYMLINK_FOLLOW ||
    oflags & ~(PREVIEW1_OFLAGS | O_NOCTTY)
  )
    return EINVAL
  if (expected !== -1n && oflags & (O_CREAT | O_EXCL)) return EINVAL
  return pathOpen(
    state,
    fd >>> 0,
    dirflags,
    ptr,
    len,
    oflags,
    rightsBase,
    rightsInheriting,
    fdflags,
    out,
    undefined,
    expected === -1n ? null : Number(expected),
    O_NOCTTY,
  )
}

export function pathOpen(
  state: WasiState,
  fd: number,
  dirflags: number,
  ptr: number,
  len: number,
  oflags: number,
  rightsBase: bigint,
  rightsInheriting: bigint,
  fdflags: number,
  fdOut: number,
  mode?: number,
  expectedAlias?: number | null,
  profileOflags = 0,
): number {
  if (oflags & ~(PREVIEW1_OFLAGS | profileOflags)) return EINVAL
  if (oflags & O_PATH) {
    const request = { dirflags, oflags, rightsBase, rightsInheriting, fdOut }
    return pathOnlyOpen(state, fd, ptr, len, request)
  }
  // As Linux's build_open_flags, O_CREAT with O_DIRECTORY is EINVAL before any lookup.
  if (oflags & O_CREAT && oflags & O_DIRECTORY) return EINVAL
  const noctty = (oflags & O_NOCTTY) !== 0
  const write = (oflags & O_WRITE) !== 0
  const cloexec = (oflags & O_CLOEXEC) !== 0
  const baseOflags = oflags & PREVIEW1_OFLAGS
  const name = readPathOperand(state, fd, ptr, len)
  const target = resolvePathDir(state, fd)
  if (typeof target === "number") return target
  const { entry: dir, handle } = target
  if (!(dir.rightsBase & RIGHT_PATH_OPEN)) return ENOTCAPABLE
  rightsBase = BigInt.asUintN(64, rightsBase)
  rightsInheriting = BigInt.asUintN(64, rightsInheriting)
  if (
    (rightsBase & dir.rightsInheriting) !== rightsBase ||
    (rightsInheriting & dir.rightsInheriting) !== rightsInheriting
  )
    return ENOTCAPABLE
  if (baseOflags & O_CREAT && !(dir.rightsBase & RIGHT_PATH_CREATE_FILE)) return ENOTCAPABLE
  if (baseOflags & O_TRUNC && !(dir.rightsBase & RIGHT_PATH_FILESTAT_SET_SIZE)) return ENOTCAPABLE
  const invalidFlags = descriptorFlagError(fdflags)
  if (invalidFlags) return invalidFlags
  const authorize = (run: () => number) =>
    withOpenRights(state, dir, baseOflags, rightsBase | rightsInheriting, run)
  fdOut >>>= 0
  if (
    expectedAlias !== undefined &&
    fdOut + CooperativeOpenRecord.Bytes > state.memory.bytes().length
  )
    return EFAULT
  const exclusive = (baseOflags & O_CREAT && baseOflags & O_EXCL) !== 0
  const follow = !exclusive && followsFinal(lookupFlags(dirflags), name)
  if (expectedAlias !== undefined) {
    if (fd >>> 0 === WASI_AT_FDCWD || dir !== state.descriptors.rootPreopen()) return ENOTCAPABLE
    const cooperative = () =>
      openCooperativePath(
        state,
        handle,
        name,
        follow,
        baseOflags,
        rightsBase,
        rightsInheriting,
        fdflags,
        fdOut,
        expectedAlias,
        noctty,
      )
    return restartableOpen(state, () => authorize(cooperative))
  }
  let finalLink: "exclusive-create" | "follow" | "nofollow" = "nofollow"
  if (exclusive) finalLink = "exclusive-create"
  else if (follow) finalLink = "follow"
  const authority = directoryHandle(dir.resource)
  const named = () => {
    if (slashedCreate(baseOflags, name)) return slashedCreateOpen(state, target, name, baseOflags)
    const alias = resolveDescriptorPath(
      state.descriptors,
      state.opts.fs,
      dir,
      name,
      finalLink,
      wasiRooted(state),
      wasiMachineId(state) !== undefined,
      handle,
    )
    return openResolvedPath(
      state,
      handle,
      name,
      follow,
      baseOflags,
      { base: rightsBase, inheriting: rightsInheriting, authority, cloexec },
      fdflags,
      fdOut,
      alias,
      mode,
      noctty,
      write,
    )
  }
  return restartableOpen(state, () => authorize(named))
}

/** The open arguments a path-only open keeps. */
interface PathOnlyRequest {
  readonly dirflags: number
  readonly oflags: number
  readonly rightsBase: bigint
  readonly rightsInheriting: bigint
  readonly fdOut: number
}

/**
 * An `O_PATH` open. As Linux's `build_open_how` keeps only `O_PATH_FLAGS` before any other check,
 * just `O_DIRECTORY`, the final-link lookup flag and close-on-exec survive, and `O_CREAT`,
 * `O_EXCL`, `O_TRUNC`, the access mode and the descriptor flags are dropped. One kernel walk
 * names the inode without opening it: no FIFO rendezvous, device, terminal, synthetic-file or
 * descriptor-alias open, and no truncation. The descriptor holds only the path rights.
 */
function pathOnlyOpen(
  state: WasiState,
  fd: number,
  ptr: number,
  len: number,
  request: PathOnlyRequest,
): number {
  const name = readPathOperand(state, fd, ptr, len)
  const target = resolvePathDir(state, fd)
  if (typeof target === "number") return target
  const { entry: dir, handle } = target
  if (!(dir.rightsBase & RIGHT_PATH_OPEN)) return ENOTCAPABLE
  const base = BigInt.asUintN(64, request.rightsBase) & RIGHTS_PATH_ONLY
  const inheriting = BigInt.asUintN(64, request.rightsInheriting)
  if ((base & dir.rightsInheriting) !== base) return ENOTCAPABLE
  if ((inheriting & dir.rightsInheriting) !== inheriting) return ENOTCAPABLE
  const fdOut = request.fdOut >>> 0
  if (fdOut + 4 > state.memory.bytes().length) return EFAULT
  const fs = state.opts.fs
  const authority = directoryHandle(dir.resource)
  const options: PathOnlyOpen = {
    follow: followsFinal(lookupFlags(request.dirflags), name),
    directory: (request.oflags & O_DIRECTORY) !== 0,
    rooted: wasiRooted(state),
    allowAbsolute: authority === ROOT_HANDLE,
    grant: { base, inheriting, authority, cloexec: (request.oflags & O_CLOEXEC) !== 0 },
  }
  const open = () => {
    const opened = fs.openPathOnly?.(handle, name, options)
    if (opened === undefined) return -ENOTSUP
    if (state.descriptors.get(opened) !== undefined) return opened
    state.descriptors.close(opened)
    return -EBADF
  }
  // A handled signal restarts the walk under `SA_RESTART`, as for every other open.
  return restartableOpen(state, () =>
    wasiWriteResult(state, withOpenRights(state, dir, 0, base | inheriting, open), fdOut),
  )
}

/**
 * Run a whole open, its lookup included, as Linux restarts `open`: a FIFO open a handled signal
 * interrupted runs again from the lookup when the first handler is `SA_RESTART`, and otherwise fails
 * `EINTR`. The interrupted attempt gave its inode handle to the kernel, which closed it.
 */
function restartableOpen(state: WasiState, open: () => number): number {
  return runInterruptibleImport(state.opts.signalDispatcher, open, () => EINTR, {
    postEffect: false,
  })
}

function openCooperativePath(
  state: WasiState,
  handle: FileHandle,
  name: string,
  follow: boolean,
  oflags: number,
  rightsBase: bigint,
  rightsInheriting: bigint,
  fdflags: number,
  out: number,
  expectedAlias: number | null,
  noctty: boolean,
): number {
  if (slashedCreate(oflags, name)) return slashedCooperativeCreate(state, handle, name, oflags)
  const lease = state.opts.fs.resolveCooperative?.(handle, name, follow, {
    expectedAlias,
    machineId: wasiMachineId(state) !== undefined,
  })
  if (lease === undefined) return ENOTSUP
  if (typeof lease === "number") return lease
  try {
    const result = capturedCooperativePath(lease.result)
    if (result === undefined) return ENOTSUP
    if (expectedAlias !== null) {
      if (result.kind !== "alias" || result.logical !== expectedAlias) return ENOTCAPABLE
      // The descriptor name is a symbolic link on Linux; see openVirtualAlias.
      if (!follow) return unfollowedLinkError(oflags)
      state.memory.view().setUint32(out + CooperativeOpenRecord.Value, result.logical, true)
      state.memory.view().setUint32(out, 1, true)
      return SUCCESS
    }
    if (result.kind === "alias") return ENOTCAPABLE
    let resolved: DescriptorPath = { device: SyntheticName.NULL }
    if (result.kind === "inode") resolved = { resolved: result }
    if (result.kind === SyntheticKind.SYNTHETIC_FILE) resolved = { syntheticFile: result.file }
    if (result.kind === "tty-device") {
      resolved = {
        ttyDevice: result.device,
        ...(result.mode === undefined ? {} : { mode: result.mode }),
      }
    }
    const error = openResolvedPath(
      state,
      handle,
      name,
      follow,
      oflags,
      { base: rightsBase, inheriting: rightsInheriting, authority: handle },
      fdflags,
      out + CooperativeOpenRecord.Value,
      resolved,
      undefined,
      noctty,
    )
    if (error === SUCCESS) state.memory.view().setUint32(out, 0, true)
    return error
  } finally {
    lease.release()
  }
}

/**
 * Open a virtual entry the lookup named: a terminal device, a synthetic file, `/dev/null` or a
 * descriptor alias such as `/dev/fd/N`.
 */
function openVirtualAlias(
  state: WasiState,
  handle: FileHandle,
  name: string,
  follow: boolean,
  alias: Exclude<DescriptorPath, { resolved: ResolvedPath }>,
  oflags: number,
  grant: WasiOpenRequest,
  fdflags: number,
  fdOut: number,
  noctty: boolean,
  write: boolean,
): number {
  const { base: rightsBase, inheriting: rightsInheriting } = grant
  if ("ttyDevice" in alias) {
    return openTtyDevice(
      state,
      handle,
      name,
      follow,
      alias.ttyDevice,
      oflags,
      fdflags,
      grant,
      fdOut,
      false,
      noctty,
    )
  }
  if ("syntheticFile" in alias) {
    if (fdOut + 4 > state.memory.bytes().length) return EFAULT
    return openSyntheticFile(state, alias.syntheticFile, fdflags, grant, oflags, fdOut)
  }
  if ("device" in alias) {
    if (fdOut + 4 > state.memory.bytes().length) return EFAULT
    return openDevice(state, fdflags, grant, oflags, fdOut)
  }
  const source = state.descriptors.get(alias.source)
  if (!source) return ENOENT
  const intent = openIntent(oflags, write)
  const refused = finalLinkErrno(intent, follow, OPEN_ERRNOS)
  if (refused !== undefined) return refused
  if (source.resource.kind === NodeKinds.DIRECTORY && refusesDirectoryOpen(intent)) return EISDIR
  // The reopen itself takes neither O_CREAT nor O_EXCL.
  if (fdOut + 4 > state.memory.bytes().length) return EFAULT
  const reopenFlags = oflags & ~(O_CREAT | O_EXCL)
  return reopenFd(
    state,
    alias.source,
    reopenFlags,
    fdflags,
    rightsBase,
    rightsInheriting,
    fdOut,
    true,
    grant.cloexec,
  )
}

function openResolvedPath(
  state: WasiState,
  handle: FileHandle,
  name: string,
  follow: boolean,
  oflags: number,
  grant: WasiOpenRequest,
  fdflags: number,
  fdOut: number,
  alias: DescriptorPath | number | undefined,
  mode?: number,
  noctty = false,
  write = false,
): number {
  if (typeof alias === "number") {
    if (alias === EINTR && isInterruptPending(state.opts)) throw new RestartError(RestartClass.SYS)
    return alias
  }
  if (alias !== undefined && !("resolved" in alias)) {
    return openVirtualAlias(
      state,
      handle,
      name,
      follow,
      alias,
      oflags,
      grant,
      fdflags,
      fdOut,
      noctty,
      write,
    )
  }
  const path =
    alias?.resolved ??
    resolvePath(
      state.opts.fs,
      handle,
      name,
      follow,
      wasiRooted(state),
      false,
      grant.authority === ROOT_HANDLE,
    )
  if (typeof path === "number") {
    if (path === EINTR && isInterruptPending(state.opts)) throw new RestartError(RestartClass.SYS)
    return path
  }
  // An embedder's resolution may report the slash for a name that does not spell one.
  if (oflags & O_CREAT && path.trailingSlash) return EISDIR
  const node = path.node
  if (node !== undefined && oflags & O_CREAT && oflags & O_EXCL)
    return path.trailingSlash ? ENOTDIR : EEXIST
  const stat = node === undefined ? undefined : state.opts.fs.stat(node)
  const refused = refusedOpen(path, stat, oflags, write)
  if (refused !== undefined) return refused
  if (stat?.ttyDevice !== undefined) {
    return openTtyDevice(
      state,
      handle,
      name,
      follow,
      stat.ttyDevice,
      oflags,
      fdflags,
      grant,
      fdOut,
      path.trailingSlash,
      noctty,
    )
  }
  fdOut >>>= 0
  if (fdOut + 4 > state.memory.bytes().length) return EFAULT
  if (oflags & O_CREAT && (stat === undefined || stat.kind === NodeKinds.FILE)) {
    return openCreatedFile(state, path, oflags, grant, fdflags, follow, mode, fdOut)
  }
  return wasiWriteResult(state, openExisting(state, node!, stat!, oflags, fdflags, grant), fdOut)
}

/**
 * Open the inode a lookup found. A FIFO's open parks in the kernel until a partner arrives, as
 * Linux's `fifo_open` sleeps, and a job stop parks it until the process continues. A handled
 * signal interrupts it: `RestartError` sends the whole open back to `restartableOpen`.
 */
function openExisting(
  state: WasiState,
  node: FileHandle,
  stat: FileStat,
  oflags: number,
  fdflags: number,
  grant: WasiOpenRequest,
): number {
  const kind = stat.kind === NodeKinds.DIRECTORY ? "directory" : "file"
  const fifoWait = stat.kind === NodeKinds.FIFO ? wasiWaitControl(state.opts) : undefined
  try {
    return openInode(
      state.descriptors,
      state.opts.fs,
      node,
      kind,
      oflags,
      fdflags,
      grant,
      stat,
      fifoWait,
    )
  } catch (error) {
    if (error instanceof InterruptedDownload) return -EINTR
    if (interruptedOpen(state, error)) throw new RestartError(RestartClass.SYS)
    throw error
  }
}

/** Whether a FIFO open failed `EINTR` because a signal is pending for the guest. */
function interruptedOpen(state: WasiState, error: unknown): boolean {
  return error instanceof FilesystemError && error.errno === EINTR && isInterruptPending(state.opts)
}

/** Whether an open is `O_CREAT` of a name ending in '/'. */
function slashedCreate(oflags: number, name: string): boolean {
  return (oflags & O_CREAT) !== 0 && name.endsWith("/")
}

/** Whether the last component of `bare`, a name without its trailing slashes, is `.`, `..` or the root. */
function endsInDot(bare: string): boolean {
  const last = bare.slice(bare.lastIndexOf("/") + 1)
  return last === "" || last === "." || last === ".."
}

/** The answer to a slashed `O_CREAT` open whose parents resolved; see {@link slashedCreateErrno}. */
function slashedCreateAnswer(bare: string, oflags: number): number {
  return slashedCreateErrno(endsInDot(bare), (oflags & O_EXCL) !== 0, OPEN_ERRNOS)
}

/**
 * A slashed `O_CREAT` open. The bare name is looked up without following its last component, so
 * an error naming a parent stays. A walk that fails is retried through the descriptor namespace,
 * where `/dev/null`, `/dev/stdin` and `/dev/fd/N` resolve.
 */
function slashedCreateOpen(
  state: WasiState,
  { entry: dir, handle, allowAbsolute }: PathDir,
  name: string,
  oflags: number,
): number {
  const bare = withoutTrailingSlashes(name)!
  const lookup = bare || "/"
  const rooted = wasiRooted(state)
  const ordinary = resolvePath(state.opts.fs, handle, lookup, false, rooted, false, allowAbsolute)
  if (typeof ordinary !== "number") return slashedCreateAnswer(bare, oflags)
  const alias = resolveDescriptorPath(
    state.descriptors,
    state.opts.fs,
    dir,
    lookup,
    "nofollow",
    rooted,
    wasiMachineId(state) !== undefined,
    handle,
  )
  if (alias === undefined) return ordinary
  return typeof alias === "number" ? alias : slashedCreateAnswer(bare, oflags)
}

/**
 * {@link slashedCreateOpen} through the filesystem's guarded lookup, which holds what it finds and
 * so refuses some last components (a FIFO) that Linux never looks up. When the bare name fails,
 * the answer comes from its parents alone.
 */
function slashedCooperativeCreate(
  state: WasiState,
  handle: FileHandle,
  name: string,
  oflags: number,
): number {
  const bare = withoutTrailingSlashes(name)!
  const found = cooperativeLookup(state, handle, bare || name, false)
  if (typeof found !== "number") return slashedCreateAnswer(bare, oflags)
  if (endsInDot(bare)) return found
  const parents = cooperativeLookup(
    state,
    handle,
    bare.slice(0, bare.lastIndexOf("/") + 1) || ".",
    true,
  )
  if (typeof parents === "number") return parents
  return parents.kind === "inode" && parents.node === undefined
    ? ENOENT
    : slashedCreateAnswer(bare, oflags)
}

/** What the guarded lookup of `path` finds, or its errno. */
function cooperativeLookup(
  state: WasiState,
  handle: FileHandle,
  path: string,
  follow: boolean,
): CooperativePath | number {
  const lease = state.opts.fs.resolveCooperative?.(handle, path, follow, {
    expectedAlias: null,
    machineId: wasiMachineId(state) !== undefined,
  })
  if (lease === undefined) return ENOTSUP
  if (typeof lease === "number") return lease
  try {
    return capturedCooperativePath(lease.result) ?? ENOTSUP
  } finally {
    lease.release()
  }
}

/** The WASI numbering of the errnos the shared open rules (core/control/open-rules.ts) choose. */
const OPEN_ERRNOS = { EEXIST, EISDIR, ELOOP, ENOTDIR } as const

/** What an open of `oflags`, for writing when `write` is set, asks of the file it reaches. */
function openIntent(oflags: number, write: boolean): OpenIntent {
  return {
    create: (oflags & O_CREAT) !== 0,
    exclusive: (oflags & O_EXCL) !== 0,
    truncate: (oflags & O_TRUNC) !== 0,
    write,
    directory: (oflags & O_DIRECTORY) !== 0,
  }
}

/** The WASI errno an open reports for a final symbolic link it does not follow. */
function unfollowedLinkError(oflags: number): number {
  return unfollowedLinkErrno((oflags & O_DIRECTORY) !== 0, OPEN_ERRNOS)
}

/** The error for opening what the lookup found (or did not find), if the open cannot proceed. */
function refusedOpen(
  path: ResolvedPath,
  stat: FileStat | undefined,
  oflags: number,
  write: boolean,
) {
  if (stat === undefined) {
    return !(oflags & O_CREAT) || path.trailingSlash ? ENOENT : undefined
  }
  if (stat.kind === NodeKinds.DIRECTORY && refusesDirectoryOpen(openIntent(oflags, write)))
    return EISDIR
  if (stat.kind === NodeKinds.SYMLINK) return unfollowedLinkError(oflags)
  if (stat.kind === NodeKinds.SOCKET) return ENXIO
  return undefined
}

/** One atomic open that creates the file or opens the entry already there. */
function openCreatedFile(
  state: WasiState,
  path: ResolvedPath,
  oflags: number,
  grant: WasiOpenRequest,
  fdflags: number,
  follow: boolean,
  mode: number | undefined,
  fdOut: number,
): number {
  const result = createFile(state, path, oflags, grant, fdflags, follow, mode)
  if (typeof result !== "number") {
    if (result instanceof InterruptedDownload) return EINTR
    if (result.error === EINTR && isInterruptPending(state.opts)) {
      throw new RestartError(RestartClass.SYS)
    }
    return result.error
  }
  let kind: FileStat["kind"]
  try {
    kind = state.opts.fs.openedKind?.(result) ?? state.opts.fs.stat(result).kind
  } catch (error) {
    // A failed stat leaves the created file's slot without a guest binding.
    state.opts.fs.release(result)
    throw error
  }
  if (kind === NodeKinds.DIRECTORY) {
    state.opts.fs.release(result)
    return EISDIR
  }
  const opened = openInode(
    state.descriptors,
    state.opts.fs,
    result,
    "file",
    oflags & ~O_TRUNC,
    fdflags,
    grant,
    { kind },
  )
  if (opened < 0) state.opts.fs.release(result)
  return wasiWriteResult(state, opened, fdOut)
}

function createFile(
  state: WasiState,
  path: ResolvedPath,
  oflags: number,
  grant: WasiOpenRequest,
  fdflags: number,
  follow: boolean,
  mode: number | undefined,
): FileHandle | { error: number } {
  const retained = retainIntent(grant.base, fdflags, (oflags & O_TRUNC) !== 0)
  const intent = {
    ...retained,
    access: retained?.access ?? OpenAccess.READWRITE,
    follow,
    grant,
  }
  return state.opts.fs.create(path, "file", (oflags & O_EXCL) !== 0, intent, mode)
}
