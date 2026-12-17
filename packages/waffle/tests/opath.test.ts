import { afterEach, describe, expect, test } from "bun:test"
import {
  EACCES,
  EBADF,
  ELOOP,
  ENOENT,
  ENOTDIR,
  ENOTSOCK,
  ENXIO,
  SUCCESS,
} from "../core/control/errno.js"
import { type Resource } from "../core/descriptors.js"
import { NodeKinds, PathTarget, type PathTargetValue } from "../core/node-kinds.js"
import { OpenAccess } from "../core/open-access.js"
import {
  RIGHTS_ALL,
  RIGHTS_PATH_ONLY,
  RIGHTS_SET_MODE,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_WRITE,
  RIGHT_PATH_FILESTAT_SET_MODE,
} from "../core/rights.js"
import { SlotKind } from "../core/slot-kind.js"
import { Wasi } from "../core/wasi.js"
import {
  EVENTTYPE_FD_READ,
  FT_CHAR,
  FT_DIR,
  FT_FILE,
  FT_SYMLINK,
  FT_UNKNOWN,
  LOOKUP_SYMLINK_FOLLOW,
  O_CLOEXEC,
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
  O_PATH,
  O_TRUNC,
  O_WRITE,
} from "../core/wasi/constants.js"
import { installLibcProfile } from "../core/wasi/libc-profile.js"
import type { KernelSocketEndpoint } from "../browser/net/endpoints.js"
import { claimLaneSocket } from "../browser/net/socket-claim.js"
import {
  NET_LANE_HEADER_BYTES,
  NET_WORD_DESC_ID,
  NET_WORD_FD,
  NET_WORD_INCARNATION,
} from "../browser/net/socket-lane-layout.js"
import { createRuntimeNetImports } from "../browser/worker/socket-abi.js"
import type { KernelSocketClient, KernelSocketStreamHost } from "../browser/worker/socket-client.js"
import { SharedSlotTableWriter, SlotAccess, slotTableByteLength } from "../vfs/kernel/slot-table.js"
import { ProcessABI, type ProcessService } from "../proc/abi.js"
import { createFilesystemDescriptorCodec } from "../proc/filesystem-codec.js"
import { parseSpawnRequestJson } from "../proc/owner/spawn-action-parse.js"
import { DescriptorTable } from "../core/descriptors.js"
import { allocateTtyTable, TtyIoctl } from "../proc/tty/table.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"
import { OfdResourceKind } from "../vfs/kernel/ofd-resource-kind.js"
import { descriptorLinkText } from "../vfs/kernel/proc-link-text.js"
import { createSiblingVfsIdentity, VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import { StatFlagBit, VfsOpcode } from "../vfs/transport/lane-layout.js"
import { decodeSlotDescription, encodeSlotDescription } from "../vfs/transport/slot-description.js"
import type { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { encodePathBytes } from "../core/path-bytes.js"
import { createExactOwnerHarness, exactRootSpawnRequest } from "./fixtures/exact-owner.js"
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js"
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js"
import {
  connectTestVfsIdentity,
  createTestVfsIdentity,
  reserveTestVfsSuccessor,
  TestVfs,
} from "./vfs-test-fs.js"

// Path-only descriptors (Linux `O_PATH`): an open that names an inode without opening it. Each
// probe row below is one way Waffle answered an `O_PATH`-less approximation differently from Linux.

const ROOT = 3
const PATH_AT = 256
const OUT_AT = 512
const STAT_AT = 1024
const IO_AT = 2048
const DATA_AT = 4096
const EXT_FILESTAT_BYTES = 96
/** Preview 1 filestat: the filetype byte. */
const FILESTAT_FILETYPE = 16
/** Preview 1 filestat: the size. */
const FILESTAT_SIZE = 32
/** Extended filestat: the flags word, then the mode word. */
const EXT_FLAGS = 64
const EXT_MODE = 68
const EXT_FLAG_FIFO = 1 << 3
/** Preview 1 fdstat: filetype u8, flags u16 at 2, base rights at 8, inheriting at 16. */
const FDSTAT_FLAGS = 2
const FDSTAT_BASE = 8
const FDSTAT_INHERITING = 16
/** One poll subscription and its event. */
const SUB_AT = 6144
const EVENT_AT = 6400
const NEVENTS_AT = 6656
const SUB_TAG = 8
const SUB_FD = 16
const EVENT_ERRNO = 8
const EPOLL_EVENT_AT = 6720
const EPOLL_CTL_ADD = 1
/** POSIX spawn oflags, as wasi-libc numbers them. */
const POSIX_O_CREAT = 0x1000
const POSIX_O_DIRECTORY = 0x2000
const POSIX_O_TRUNC = 0x8000
const POSIX_O_NONBLOCK = 0x0004
const POSIX_O_NOFOLLOW = 0x01000000
const POSIX_O_EXEC = 0x02000000
const POSIX_O_RDONLY = 0x04000000
const POSIX_O_SEARCH = 0x08000000
const POSIX_O_CLOEXEC = 0x20000000
/** libc's `O_PATH` takes `O_SEARCH`'s bit. */
const POSIX_O_PATH = POSIX_O_SEARCH
const OPEN_AND_IO_RIGHTS = RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_READDIR

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const cleanup: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed()) await stop()
})

const preview1 = guestModule("wasi_snapshot_preview1", [
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
  { name: "fd_close", parameters: ["i32"] },
  { name: "fd_renumber", parameters: ["i32", "i32"] },
  { name: "fd_fdstat_get", parameters: ["i32", "i32"] },
  { name: "fd_fdstat_set_flags", parameters: ["i32", "i32"] },
  { name: "fd_fdstat_set_rights", parameters: ["i32", "i64", "i64"] },
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
  { name: "fd_filestat_set_size", parameters: ["i32", "i64"] },
  { name: "fd_filestat_set_times", parameters: ["i32", "i64", "i64", "i32"] },
  { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_pread", parameters: ["i32", "i32", "i32", "i64", "i32"] },
  { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_seek", parameters: ["i32", "i64", "i32", "i32"] },
  { name: "fd_tell", parameters: ["i32", "i32"] },
  { name: "fd_sync", parameters: ["i32"] },
  { name: "fd_datasync", parameters: ["i32"] },
  { name: "fd_advise", parameters: ["i32", "i64", "i64", "i32"] },
  { name: "fd_allocate", parameters: ["i32", "i64", "i64"] },
  { name: "fd_readdir", parameters: ["i32", "i32", "i32", "i64", "i32"] },
  { name: "path_readlink", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
  { name: "path_symlink", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "path_create_directory", parameters: ["i32", "i32", "i32"] },
  { name: "path_filestat_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "poll_oneoff", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "sock_shutdown", parameters: ["i32", "i32"] },
])

const runtimeFs = guestModule("runtime_fs", [
  {
    name: "path_open_mode",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32", "i32"],
  },
  { name: "path_mkfifo", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_filestat_ext", parameters: ["i32", "i32", "i32"] },
  { name: "fd_filestat_set_mode", parameters: ["i32", "i32"] },
  { name: "path_filestat_set_mode", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "path_access", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "fd_get_seals", parameters: ["i32", "i32"] },
  { name: "fd_add_seals", parameters: ["i32", "i32"] },
  { name: "fd_lock", parameters: ["i32", "i32", "i32", "i32", "i64", "i64", "i32"] },
  { name: "fd_flock", parameters: ["i32", "i32"] },
  { name: "watch_open", parameters: ["i32", "i32", "i32"] },
  { name: "fchdir", parameters: ["i32"] },
  { name: "getcwd", parameters: ["i32", "i32", "i32"] },
])

/** How the guest's calls see one lane. */
interface Guest {
  readonly wasi: Wasi
  readonly memory: WebAssembly.Memory
  call(name: string, ...args: (number | bigint)[]): number
  profileCall(name: string, ...args: (number | bigint)[]): number
}

interface OpenOptions {
  readonly dirfd?: number
  readonly follow?: boolean
  readonly oflags?: number
  readonly base?: bigint
  readonly inheriting?: bigint
  readonly mode?: number
}

function putPath(guest: Guest, path: string): number {
  const bytes = encoder.encode(path)
  new Uint8Array(guest.memory.buffer, PATH_AT, bytes.byteLength).set(bytes)
  return bytes.byteLength
}

/** `path_open_mode`: the new descriptor, or the errno as a negative. */
function open(guest: Guest, path: string, options: OpenOptions = {}): number {
  const errno = guest.profileCall(
    "path_open_mode",
    options.dirfd ?? ROOT,
    options.follow === false ? 0 : LOOKUP_SYMLINK_FOLLOW,
    PATH_AT,
    putPath(guest, path),
    options.oflags ?? 0,
    options.base ?? RIGHTS_ALL,
    options.inheriting ?? RIGHTS_ALL,
    0,
    options.mode ?? 0o644,
    OUT_AT,
  )
  if (errno !== SUCCESS) return -errno
  return new DataView(guest.memory.buffer).getUint32(OUT_AT, true)
}

/** A path-only descriptor for `path`. */
function openPath(guest: Guest, path: string, options: OpenOptions = {}): number {
  return open(guest, path, { ...options, oflags: O_PATH | (options.oflags ?? 0) })
}

function view(guest: Guest): DataView {
  return new DataView(guest.memory.buffer)
}

function fdstat(guest: Guest, fd: number) {
  const errno = guest.call("fd_fdstat_get", fd, STAT_AT)
  const v = view(guest)
  return {
    errno,
    filetype: v.getUint8(STAT_AT),
    flags: v.getUint16(STAT_AT + FDSTAT_FLAGS, true),
    base: v.getBigUint64(STAT_AT + FDSTAT_BASE, true),
    inheriting: v.getBigUint64(STAT_AT + FDSTAT_INHERITING, true),
  }
}

/** The libc profile's `fstat`: the extended filestat of `fd`. */
function fstat(guest: Guest, fd: number) {
  const errno = guest.profileCall("fd_filestat_ext", fd, STAT_AT, EXT_FILESTAT_BYTES)
  const v = view(guest)
  return {
    errno,
    ino: v.getBigUint64(STAT_AT + 8, true),
    filetype: v.getUint8(STAT_AT + FILESTAT_FILETYPE),
    size: v.getBigUint64(STAT_AT + FILESTAT_SIZE, true),
    fifo: (v.getUint32(STAT_AT + EXT_FLAGS, true) & EXT_FLAG_FIFO) !== 0,
    mode: v.getUint32(STAT_AT + EXT_MODE, true),
  }
}

/** `readlinkat(fd, path)`: the target, or the errno as a number. */
function readlink(guest: Guest, fd: number, path: string): string | number {
  const len = putPath(guest, path)
  const errno = guest.call("path_readlink", fd, PATH_AT, len, DATA_AT, 256, OUT_AT)
  if (errno !== SUCCESS) return errno
  const count = view(guest).getUint32(OUT_AT, true)
  return decoder.decode(new Uint8Array(guest.memory.buffer, DATA_AT, count).slice())
}

function readText(guest: Guest, fd: number): { errno: number; text: string } {
  const v = view(guest)
  v.setUint32(IO_AT, DATA_AT, true)
  v.setUint32(IO_AT + 4, 64, true)
  const errno = guest.call("fd_read", fd, IO_AT, 1, OUT_AT)
  const count = errno === SUCCESS ? v.getUint32(OUT_AT, true) : 0
  return {
    errno,
    text: decoder.decode(new Uint8Array(guest.memory.buffer, DATA_AT, count).slice()),
  }
}

function writeText(guest: Guest, fd: number, text: string): number {
  const bytes = encoder.encode(text)
  new Uint8Array(guest.memory.buffer, DATA_AT, bytes.byteLength).set(bytes)
  const v = view(guest)
  v.setUint32(IO_AT, DATA_AT, true)
  v.setUint32(IO_AT + 4, bytes.byteLength, true)
  return guest.call("fd_write", fd, IO_AT, 1, OUT_AT)
}

/** Write `text` to a new file at `path`. */
function createFile(guest: Guest, path: string, text: string, mode = 0o644): void {
  const fd = open(guest, path, { oflags: O_CREAT | O_TRUNC | O_WRITE, mode })
  expect([path, fd >= 0]).toEqual([path, true])
  expect(writeText(guest, fd, text)).toBe(SUCCESS)
  expect(guest.call("fd_close", fd)).toBe(SUCCESS)
}

function mkdir(guest: Guest, path: string): void {
  expect(guest.call("path_create_directory", ROOT, PATH_AT, putPath(guest, path))).toBe(SUCCESS)
}

function symlink(guest: Guest, target: string, path: string): void {
  const targetBytes = encoder.encode(target)
  new Uint8Array(guest.memory.buffer, DATA_AT, targetBytes.byteLength).set(targetBytes)
  const len = putPath(guest, path)
  expect(guest.call("path_symlink", DATA_AT, targetBytes.byteLength, ROOT, PATH_AT, len)).toBe(
    SUCCESS,
  )
}

/** One poll subscription for readability of `fd`: the event's errno. */
function pollErrno(guest: Guest, fd: number): number {
  const v = view(guest)
  new Uint8Array(guest.memory.buffer, SUB_AT, 48).fill(0)
  v.setBigUint64(SUB_AT, 0x77n, true)
  v.setUint8(SUB_AT + SUB_TAG, EVENTTYPE_FD_READ)
  v.setUint32(SUB_AT + SUB_FD, fd, true)
  expect(guest.call("poll_oneoff", SUB_AT, EVENT_AT, 1, NEVENTS_AT)).toBe(SUCCESS)
  expect(v.getUint32(NEVENTS_AT, true)).toBe(1)
  expect(v.getBigUint64(EVENT_AT, true)).toBe(0x77n)
  return v.getUint16(EVENT_AT + EVENT_ERRNO, true)
}

/** A single-lane guest over a test filesystem with `/dev` mounted, counting terminal opens. */
function createGuest(): Guest & { readonly ttyOpens: () => number; readonly abi: ProcessABI } {
  const ttyTable = allocateTtyTable()
  const fs = new TestVfs({ ttyTable })
  let ttyOpens = 0
  const memory = new WebAssembly.Memory({ initial: 4 })
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: { "/": "/" },
    namespaces: { env: { memory } },
    ttyDevices: {
      open: () => {
        ttyOpens++
        return ENXIO
      },
      setMode: () => ENXIO,
    },
    stdout() {},
    stderr() {},
    sleep() {},
  })
  installLibcProfile(wasi)
  const p1 = new WebAssembly.Instance(preview1, wasi.imports(preview1))
  const rfs = new WebAssembly.Instance(runtimeFs, wasi.imports(runtimeFs))
  wasi.start(p1)
  const abi = new ProcessABI({
    pid: 1,
    processIdentity: { pid: 1, parentPid: 0 },
    memory,
    descriptors: wasi.descriptors,
    fs,
    service: {} as ProcessService,
    signals: workerProcessState(createWorkerProcessTransport()).signals,
    wake: new Int32Array(new SharedArrayBuffer(4)),
  })
  cleanup.push(() => {
    wasi.descriptors.dispose()
    fs.close()
  })
  return {
    wasi,
    memory,
    abi,
    ttyOpens: () => ttyOpens,
    call: (name, ...args) => guestFunction(p1, name)(...args),
    profileCall: (name, ...args) => guestFunction(rfs, name)(...args),
  }
}

/** A guest lane over a kernel lane, with the libc profile. */
function laneGuest(lane: KernelLane): Guest {
  return {
    wasi: lane.wasi,
    memory: lane.memory,
    call: lane.call,
    profileCall: lane.profileCall,
  }
}

/** Make a FIFO through the kernel, as `mkfifo` does. */
async function mkfifo(client: VfsGuestClient, path: string): Promise<void> {
  const reply = await client.invokeAsync(
    VfsOpcode.MKFIFO_AT,
    StatFlagBit.ROOTED,
    -1n,
    0o600n,
    0n,
    encodePathBytes(path),
  )
  expect(reply.errno).toBe(SUCCESS)
}

describe("path-only open", () => {
  test("names a mode-0000 file the caller cannot open", () => {
    const guest = createGuest()
    createFile(guest, "locked", "secret", 0)
    expect(open(guest, "locked", { base: RIGHT_FD_READ })).toBe(-EACCES)
    const fd = openPath(guest, "locked")
    expect(fd).toBeGreaterThanOrEqual(0)
    const stat = fstat(guest, fd)
    expect(stat).toMatchObject({ errno: SUCCESS, filetype: FT_FILE, mode: 0 })
    expect(readText(guest, fd).errno).toBe(EBADF)
  })

  test("with O_NOFOLLOW gives a descriptor for the symbolic link itself", () => {
    const guest = createGuest()
    createFile(guest, "target", "data")
    symlink(guest, "target", "link")
    expect(open(guest, "link", { follow: false, base: RIGHT_FD_READ })).toBe(-ELOOP)
    const fd = openPath(guest, "link", { follow: false })
    expect(fd).toBeGreaterThanOrEqual(0)
    expect(fdstat(guest, fd)).toMatchObject({ errno: SUCCESS, filetype: FT_SYMLINK })
    expect(fstat(guest, fd)).toMatchObject({ errno: SUCCESS, filetype: FT_SYMLINK })
    const followed = openPath(guest, "link")
    expect(fstat(guest, followed)).toMatchObject({ errno: SUCCESS, filetype: FT_FILE, size: 4n })
    expect(openPath(guest, "link", { follow: false, oflags: O_DIRECTORY })).toBe(-ENOTDIR)
  })

  test("names a FIFO without waiting for a partner", () => {
    const guest = createGuest()
    expect(guest.profileCall("path_mkfifo", ROOT, PATH_AT, putPath(guest, "fifo"), 0o600)).toBe(
      SUCCESS,
    )
    const fd = openPath(guest, "fifo")
    expect(fd).toBeGreaterThanOrEqual(0)
    expect(fstat(guest, fd)).toMatchObject({ errno: SUCCESS, fifo: true })
    expect(readText(guest, fd).errno).toBe(EBADF)
    expect(writeText(guest, fd, "x")).toBe(EBADF)
  })

  test("names /dev/ptmx without allocating a terminal", () => {
    const guest = createGuest()
    expect(open(guest, "dev/ptmx", { base: RIGHT_FD_READ | RIGHT_FD_WRITE })).toBe(-ENXIO)
    expect(guest.ttyOpens()).toBe(1)
    const fd = openPath(guest, "dev/ptmx")
    expect(fd).toBeGreaterThanOrEqual(0)
    expect(guest.ttyOpens()).toBe(1)
    expect(fdstat(guest, fd)).toMatchObject({ errno: SUCCESS, filetype: FT_CHAR })
    // TIOCGPTN on the descriptor is EBADF, not ENOTTY.
    const tty = guest.abi.imports.tty_ioctl!
    expect(tty(fd, TtyIoctl.TIOCGPTN, OUT_AT)).toBe(-EBADF)
  })

  test("keeps only O_DIRECTORY, the lookup flag and close-on-exec", () => {
    const guest = createGuest()
    createFile(guest, "file", "kept")
    mkdir(guest, "dir")
    const dir = openPath(guest, "dir", { oflags: O_CREAT | O_DIRECTORY })
    expect(dir).toBeGreaterThanOrEqual(0)
    expect(fdstat(guest, dir)).toMatchObject({ errno: SUCCESS, filetype: FT_DIR })
    // O_CREAT, O_EXCL and O_TRUNC are dropped: nothing is created, nothing truncated.
    expect(openPath(guest, "missing", { oflags: O_CREAT | O_EXCL })).toBe(-ENOENT)
    expect(open(guest, "missing", { base: RIGHT_FD_READ })).toBe(-ENOENT)
    const file = openPath(guest, "file", { oflags: O_TRUNC | O_WRITE })
    expect(fstat(guest, file)).toMatchObject({ errno: SUCCESS, size: 4n })
    expect(openPath(guest, "file", { oflags: O_DIRECTORY })).toBe(-ENOTDIR)
    // The descriptor holds the path rights only: no read, write or readdir.
    const stat = fdstat(guest, file)
    expect(stat.flags).toBe(0)
    expect(stat.base & OPEN_AND_IO_RIGHTS).toBe(0n)
    expect(stat.base & ~RIGHTS_PATH_ONLY).toBe(0n)
    expect(stat.base & RIGHT_FD_FILESTAT_GET).toBe(RIGHT_FD_FILESTAT_GET)
  })

  test("asked for every right, keeps the path mode right and not the descriptor one", () => {
    const guest = createGuest()
    createFile(guest, "file", "data")
    const base = RIGHTS_ALL | RIGHTS_SET_MODE
    const opened = fdstat(guest, open(guest, "file", { base }))
    expect(opened.errno).toBe(SUCCESS)
    expect(opened.base & RIGHTS_SET_MODE).toBe(RIGHTS_SET_MODE)
    const pathOnly = fdstat(guest, openPath(guest, "file", { base }))
    expect(pathOnly.errno).toBe(SUCCESS)
    expect(pathOnly.base & RIGHTS_SET_MODE).toBe(RIGHT_PATH_FILESTAT_SET_MODE)
  })

  test("refuses every other operation with EBADF before its rights", () => {
    const guest = createGuest()
    createFile(guest, "file", "data")
    mkdir(guest, "dir")
    const fd = openPath(guest, "file")
    const dir = openPath(guest, "dir", { oflags: O_DIRECTORY })
    const v = view(guest)
    v.setUint32(IO_AT, DATA_AT, true)
    v.setUint32(IO_AT + 4, 4, true)
    const calls: [string, number][] = [
      ["fd_read", guest.call("fd_read", fd, IO_AT, 1, OUT_AT)],
      ["fd_pread", guest.call("fd_pread", fd, IO_AT, 1, 0n, OUT_AT)],
      ["fd_write", guest.call("fd_write", fd, IO_AT, 1, OUT_AT)],
      ["fd_seek", guest.call("fd_seek", fd, 0n, 0, OUT_AT)],
      ["fd_tell", guest.call("fd_tell", fd, OUT_AT)],
      ["fd_fdstat_set_flags", guest.call("fd_fdstat_set_flags", fd, 0)],
      ["fd_filestat_set_size", guest.call("fd_filestat_set_size", fd, 0n)],
      ["fd_filestat_set_times", guest.call("fd_filestat_set_times", fd, 0n, 0n, 0)],
      ["fd_sync", guest.call("fd_sync", fd)],
      ["fd_datasync", guest.call("fd_datasync", fd)],
      ["fd_advise", guest.call("fd_advise", fd, 0n, 0n, 0)],
      ["fd_allocate", guest.call("fd_allocate", fd, 0n, 1n)],
      ["fd_readdir", guest.call("fd_readdir", dir, DATA_AT, 256, 0n, OUT_AT)],
      ["sock_shutdown", guest.call("sock_shutdown", fd, 1)],
      ["fd_filestat_set_mode", guest.profileCall("fd_filestat_set_mode", fd, 0o600)],
      ["fd_get_seals", guest.profileCall("fd_get_seals", fd, OUT_AT)],
      ["fd_add_seals", guest.profileCall("fd_add_seals", fd, 1)],
      ["fd_flock", guest.profileCall("fd_flock", fd, 2)],
      ["watch_open", guest.profileCall("watch_open", fd, 0, OUT_AT)],
    ]
    expect(calls.filter(([, errno]) => errno !== EBADF)).toEqual([])
    const epoll = guest.abi.imports.epoll_ctl!
    expect(epoll(fd, EPOLL_CTL_ADD, fd, EPOLL_EVENT_AT)).toBe(-EBADF)
    // fstat still answers, on the file and on the directory.
    expect(guest.call("fd_filestat_get", fd, STAT_AT)).toBe(SUCCESS)
    expect(fstat(guest, dir)).toMatchObject({ errno: SUCCESS, filetype: FT_DIR })
  })

  test("polls as POLLNVAL: its subscription reports EBADF", () => {
    const guest = createGuest()
    createFile(guest, "file", "data")
    const fd = openPath(guest, "file")
    expect(fd).toBeGreaterThanOrEqual(0)
    expect(pollErrno(guest, fd)).toBe(EBADF)
    const opened = open(guest, "file", { base: RIGHTS_ALL })
    expect(pollErrno(guest, opened)).toBe(SUCCESS)
  })

  test("readlinkat with an empty path reads a symbolic link descriptor", () => {
    const guest = createGuest()
    createFile(guest, "target", "data")
    symlink(guest, "target", "link")
    const link = openPath(guest, "link", { follow: false })
    expect(readlink(guest, link, "")).toBe("target")
    expect(readlink(guest, openPath(guest, "target"), "")).toBe(ENOENT)
    expect(readlink(guest, open(guest, "target", { base: RIGHTS_ALL }), "")).toBe(ENOENT)
    expect(guest.call("fd_close", link)).toBe(SUCCESS)
    expect(readlink(guest, link, "")).toBe(EBADF)
  })

  test("serves as a *at directory that still grants read and write beneath it", () => {
    const guest = createGuest()
    mkdir(guest, "dir")
    createFile(guest, "dir/inner", "beneath")
    const dir = openPath(guest, "dir", { oflags: O_DIRECTORY })
    expect(fdstat(guest, dir).inheriting).toBe(RIGHTS_ALL)
    const read = open(guest, "inner", { dirfd: dir, base: RIGHT_FD_READ })
    expect(readText(guest, read)).toEqual({ errno: SUCCESS, text: "beneath" })
    const written = open(guest, "new", {
      dirfd: dir,
      oflags: O_CREAT | O_WRITE,
      base: RIGHT_FD_WRITE,
    })
    expect(writeText(guest, written, "made")).toBe(SUCCESS)
    expect(readText(guest, open(guest, "dir/new", { base: RIGHT_FD_READ }))).toEqual({
      errno: SUCCESS,
      text: "made",
    })
    // A path-only file is no directory, and an empty name never reopens it.
    const file = openPath(guest, "dir/inner")
    expect(open(guest, "x", { dirfd: file, base: RIGHT_FD_READ })).toBe(-ENOTDIR)
  })

  test("a rooted '..' from a path-only root descriptor stays at the root", () => {
    const guest = createGuest()
    createFile(guest, "file", "at root")
    const root = openPath(guest, ".", { oflags: O_DIRECTORY })
    expect(root).toBeGreaterThanOrEqual(0)
    const up = openPath(guest, "..", { dirfd: root, oflags: O_DIRECTORY })
    expect(fstat(guest, up).ino).toBe(fstat(guest, root).ino)
    const file = open(guest, "../file", { dirfd: root, base: RIGHT_FD_READ })
    expect(readText(guest, file)).toEqual({ errno: SUCCESS, text: "at root" })
  })

  test("fchdir through a path-only directory", () => {
    const guest = createGuest()
    mkdir(guest, "dir")
    createFile(guest, "dir/inner", "cwd")
    const dir = openPath(guest, "dir", { oflags: O_DIRECTORY })
    expect(guest.profileCall("fchdir", dir)).toBe(SUCCESS)
    expect(guest.profileCall("getcwd", DATA_AT, 64, OUT_AT)).toBe(SUCCESS)
    const length = view(guest).getUint32(OUT_AT, true)
    expect(decoder.decode(new Uint8Array(guest.memory.buffer, DATA_AT, length).slice())).toBe(
      "/dir",
    )
    expect(guest.profileCall("fchdir", openPath(guest, "dir/inner"))).toBe(ENOTDIR)
  })

  test("a non-root caller opens a mode-0000 directory but cannot search it", () => {
    const guest = createGuest()
    mkdir(guest, "locked")
    createFile(guest, "locked/inner", "hidden")
    const len = putPath(guest, "locked")
    expect(guest.profileCall("path_filestat_set_mode", ROOT, PATH_AT, len, 0, 0)).toBe(SUCCESS)
    const dir = openPath(guest, "locked", { oflags: O_DIRECTORY })
    expect(dir).toBeGreaterThanOrEqual(0)
    expect(fdstat(guest, dir)).toMatchObject({ errno: SUCCESS, filetype: FT_DIR })
    expect(open(guest, "inner", { dirfd: dir, base: RIGHT_FD_READ })).toBe(-EACCES)
    expect(openPath(guest, "inner", { dirfd: dir })).toBe(-EACCES)
    expect(guest.profileCall("fchdir", dir)).toBe(EACCES)
  })

  test("access through a descriptor name checks the inode a path-only descriptor names", () => {
    const R_OK = 4
    const X_OK = 1
    const guest = createGuest()
    createFile(guest, "locked", "hidden")
    createFile(guest, "plain", "open")
    const len = putPath(guest, "locked")
    expect(guest.profileCall("path_filestat_set_mode", ROOT, PATH_AT, len, 0, 0)).toBe(SUCCESS)
    const access = (fd: number, amode: number) => {
      const name = putPath(guest, `dev/fd/${fd}`)
      return guest.profileCall("path_access", ROOT, PATH_AT, name, amode, LOOKUP_SYMLINK_FOLLOW)
    }
    expect(access(openPath(guest, "locked"), R_OK)).toBe(EACCES)
    expect(access(openPath(guest, "plain"), R_OK)).toBe(SUCCESS)
    expect(access(openPath(guest, ".", { oflags: O_DIRECTORY }), X_OK)).toBe(SUCCESS)
  })

  test("access through a descriptor name of a directory needs no search permission", () => {
    const F_OK = 0
    const R_OK = 4
    const X_OK = 1
    const guest = createGuest()
    mkdir(guest, "locked")
    mkdir(guest, "readOnly")
    const setMode = (path: string, mode: number) => {
      const len = putPath(guest, path)
      return guest.profileCall("path_filestat_set_mode", ROOT, PATH_AT, len, 0, mode)
    }
    expect(setMode("locked", 0o000)).toBe(SUCCESS)
    expect(setMode("readOnly", 0o400)).toBe(SUCCESS)
    const access = (path: string, amode: number) => {
      const name = putPath(guest, path)
      return guest.profileCall("path_access", ROOT, PATH_AT, name, amode, LOOKUP_SYMLINK_FOLLOW)
    }
    const locked = openPath(guest, "locked", { oflags: O_DIRECTORY })
    const readOnly = openPath(guest, "readOnly", { oflags: O_DIRECTORY })
    expect(access(`dev/fd/${locked}`, F_OK)).toBe(access("locked", F_OK))
    expect(access(`dev/fd/${locked}`, F_OK)).toBe(SUCCESS)
    expect(access(`dev/fd/${locked}`, X_OK)).toBe(EACCES)
    expect(access(`dev/fd/${readOnly}`, R_OK)).toBe(access("readOnly", R_OK))
    expect(access(`dev/fd/${readOnly}`, R_OK)).toBe(SUCCESS)
    const opened = open(guest, "readOnly", { oflags: O_DIRECTORY, base: RIGHT_FD_READ })
    expect(access(`dev/fd/${opened}`, R_OK)).toBe(SUCCESS)
  })

  test("fdstat reports the named filetype after every right is dropped", () => {
    const guest = createGuest()
    createFile(guest, "file", "data")
    expect(guest.profileCall("path_mkfifo", ROOT, PATH_AT, putPath(guest, "fifo"), 0o600)).toBe(
      SUCCESS,
    )
    const named: [string, number][] = [
      ["file", FT_FILE],
      ["fifo", FT_UNKNOWN],
      ["dev/ptmx", FT_CHAR],
    ]
    for (const [path, filetype] of named) {
      const fd = openPath(guest, path)
      expect(guest.call("fd_fdstat_set_rights", fd, 0n, 0n)).toBe(SUCCESS)
      expect([path, fdstat(guest, fd)]).toMatchObject([
        path,
        { errno: SUCCESS, filetype, base: 0n, inheriting: 0n },
      ])
    }
  })

  test("*at aliases resolve through a path-only directory as through an open one", () => {
    const guest = createGuest()
    createFile(guest, "file", "data")
    const file = open(guest, "file", { base: RIGHT_FD_READ })
    const root = openPath(guest, ".", { oflags: O_DIRECTORY })
    for (const dirfd of [ROOT, root]) {
      const alias = open(guest, `dev/fd/${file}`, { dirfd, base: RIGHT_FD_READ })
      expect([dirfd, readText(guest, alias)]).toEqual([dirfd, { errno: SUCCESS, text: "data" }])
      const hosts = open(guest, "etc/hosts", { dirfd, base: RIGHT_FD_READ })
      expect([dirfd, readText(guest, hosts).text]).toEqual([
        dirfd,
        expect.stringContaining("localhost"),
      ])
      expect([dirfd, open(guest, "dev/null", { dirfd, base: RIGHT_FD_READ }) >= 0]).toEqual([
        dirfd,
        true,
      ])
    }
    // A path-only directory reached through its descriptor name is a directory.
    const len = putPath(guest, `dev/fd/${root}/`)
    expect(
      guest.call("path_filestat_get", ROOT, LOOKUP_SYMLINK_FOLLOW, PATH_AT, len, STAT_AT),
    ).toBe(SUCCESS)
    expect(view(guest).getUint8(STAT_AT + FILESTAT_FILETYPE)).toBe(FT_DIR)
  })

  test("socket calls and the socket router refuse it with EBADF, not ENOTSOCK", () => {
    const guest = createGuest()
    createFile(guest, "file", "data")
    const fd = openPath(guest, "file")
    const opened = open(guest, "file", { base: RIGHT_FD_READ })
    const net = createRuntimeNetImports({
      client: {} as KernelSocketClient,
      host: {} as KernelSocketStreamHost,
      descriptors: guest.wasi.descriptors,
      memory: () => guest.memory,
      checkActive: () => {},
    })
    const calls = (target: number) => [
      net.listen!(target, 1),
      net.shutdown!(target, 1),
      net.getsockname!(target, DATA_AT, OUT_AT),
      net.getpeername!(target, DATA_AT, OUT_AT),
    ]
    expect(calls(fd)).toEqual([EBADF, EBADF, EBADF, EBADF])
    expect(calls(opened)).toEqual([ENOTSOCK, ENOTSOCK, ENOTSOCK, ENOTSOCK])
    // The page's router pins the slot a request names; a path-only slot is no socket to claim.
    const KERNEL_FD = 3
    const DESC_ID = 5
    const INCARNATION = 7
    const writer = new SharedSlotTableWriter(new SharedArrayBuffer(slotTableByteLength(8)))
    writer.writeSlot(KERNEL_FD, {
      descId: DESC_ID,
      kind: SlotKind.PATH,
      cloexec: false,
      nonBlock: false,
      append: false,
      datagram: false,
      access: SlotAccess.STAT,
      endpointId: 0,
      slotIncarnation: INCARNATION,
    })
    const words = new Int32Array(NET_LANE_HEADER_BYTES / 4)
    words[NET_WORD_FD] = KERNEL_FD
    words[NET_WORD_DESC_ID] = DESC_ID
    words[NET_WORD_INCARNATION] = INCARNATION
    const lane = { words, slotTable: writer.cells, pinIndex: 0 }
    const pinWords = new Int32Array(new SharedArrayBuffer(4))
    const endpoint = { fdsClosed: false, destroyed: false } as KernelSocketEndpoint
    expect(claimLaneSocket(lane, pinWords, SlotAccess.STAT, () => endpoint)).toEqual({
      error: EBADF,
    })
  })

  test("a descriptor name of a path-only descriptor opens nothing", () => {
    const guest = createGuest()
    createFile(guest, "file", "data")
    const fd = openPath(guest, "file")
    expect(open(guest, `dev/fd/${fd}`, { base: RIGHT_FD_READ })).toBe(-ENXIO)
  })
})

describe("path-only descriptors across descriptor operations", () => {
  test("dup and renumber keep the description path-only", () => {
    const guest = createGuest()
    createFile(guest, "file", "data")
    const fd = openPath(guest, "file", { oflags: O_CLOEXEC })
    expect(guest.wasi.descriptors.closeOnExec(fd)).toBe(true)
    const dup = guest.wasi.descriptors.dupFrom(fd, 20, false)
    expect(dup).toBe(20)
    expect(guest.wasi.descriptors.closeOnExec(dup)).toBe(false)
    // Renumbering moves the duplicate, without the flag, over the original.
    expect(guest.call("fd_renumber", dup, fd)).toBe(SUCCESS)
    expect(guest.wasi.descriptors.get(dup)).toBeUndefined()
    expect(guest.wasi.descriptors.closeOnExec(fd)).toBe(false)
    expect(fstat(guest, fd)).toMatchObject({ errno: SUCCESS, filetype: FT_FILE })
    expect(readText(guest, fd).errno).toBe(EBADF)
    expect(guest.wasi.descriptors.get(fd)?.resource).toMatchObject({
      kind: NodeKinds.PATH,
      target: PathTarget.FILE,
    })
  })

  test("a slot description carries every kind of inode a path-only slot names", () => {
    const described = (pathTarget: PathTargetValue | undefined) => {
      const payload = new Uint8Array(256)
      encodeSlotDescription(
        {
          fd: 5,
          generation: 1,
          descId: 2,
          slotIncarnation: 3,
          kind: pathTarget === undefined ? SlotKind.VFS : SlotKind.PATH,
          endpointId: 0,
          datagram: false,
          cloexec: true,
          access: 0,
          grant: { base: RIGHTS_PATH_ONLY, inheriting: RIGHTS_ALL },
          relay: false,
          directoryWake: false,
          viaCtty: false,
          kernelStatus: false,
          characterDevice: false,
          directory: pathTarget === PathTarget.DIRECTORY,
          pathTarget,
          append: false,
        },
        payload,
      )
      return decodeSlotDescription(5, payload)
    }
    for (const target of Object.values(PathTarget)) {
      expect(described(target)).toMatchObject({ pathTarget: target, cloexec: true })
    }
    expect(described(undefined).pathTarget).toBeUndefined()
  })

  test("a sibling thread adopts a path-only directory and uses it as a *at directory", () => {
    const identity = createTestVfsIdentity()
    const a = createKernelLane(connectTestVfsIdentity(identity), preview1, { profile: runtimeFs })
    cleanup.push(() => a.dispose())
    const b = createKernelLane(
      connectTestVfsIdentity(createSiblingVfsIdentity(identity)),
      preview1,
      {
        sibling: true,
        profile: runtimeFs,
      },
    )
    cleanup.push(() => b.dispose())
    const ga = laneGuest(a)
    const gb = laneGuest(b)
    mkdir(ga, "dir")
    createFile(ga, "dir/inner", "shared")
    symlink(ga, "dir", "link")
    const dir = openPath(ga, "dir", { oflags: O_DIRECTORY })
    const link = openPath(ga, "link", { follow: false })
    expect(b.wasi.descriptors.get(dir)?.resource).toMatchObject({
      kind: NodeKinds.PATH,
      target: PathTarget.DIRECTORY,
    })
    expect(b.wasi.descriptors.get(link)?.resource).toMatchObject({
      kind: NodeKinds.PATH,
      target: PathTarget.SYMLINK,
    })
    expect(readlink(gb, link, "")).toBe("dir")
    const inner = open(gb, "inner", { dirfd: dir, base: RIGHT_FD_READ })
    expect(readText(gb, inner)).toEqual({ errno: SUCCESS, text: "shared" })
    expect(gb.call("fd_readdir", dir, DATA_AT, 256, 0n, OUT_AT)).toBe(EBADF)
  })

  test("exec keeps a path-only descriptor and drops one marked close-on-exec", async () => {
    const identity = createTestVfsIdentity()
    const lane = createKernelLane(connectTestVfsIdentity(identity), preview1, {
      profile: runtimeFs,
    })
    cleanup.push(() => lane.dispose())
    const guest = laneGuest(lane)
    mkdir(guest, "dir")
    const kept = openPath(guest, "dir", { oflags: O_DIRECTORY })
    const dropped = openPath(guest, "dir", { oflags: O_DIRECTORY | O_CLOEXEC })
    const { staged, connection } = await reserveTestVfsSuccessor(lane.fs.connection, {
      fds: [],
      streams: [],
    })
    cleanup.push(() => connection.dispose())
    const snapshot = await staged.populate()
    const slots = snapshot?.slots ?? []
    expect(slots.map((slot) => slot.fd)).toContain(kept)
    expect(slots.map((slot) => slot.fd)).not.toContain(dropped)
    expect(slots.find((slot) => slot.fd === kept)?.resource).toBe(NodeKinds.PATH)
    await staged.publish()
    const childFs = new VfsRuntimeClient(connection.client)
    cleanup.push(() => childFs.dispose())
    const table = new DescriptorTable()
    cleanup.push(() => table.dispose())
    const description = createFilesystemDescriptorCodec(childFs).import(
      { kind: "filesystem", resource: NodeKinds.PATH, kernelFd: kept },
      kept,
    )
    const fd = table.add(description, {
      rightsBase: RIGHTS_PATH_ONLY,
      rightsInheriting: RIGHTS_ALL,
    })
    const resource = table.get(fd)!.resource as Extract<Resource, { kind: "path" }>
    expect(resource.target).toBe(PathTarget.DIRECTORY)
    expect(childFs.stat(resource.handle).kind).toBe(NodeKinds.DIRECTORY)
  })
})

describe("path-only descriptors in spawn and fork", () => {
  test("a spawn file action with O_PATH keeps only the path-only flags", () => {
    const parse = (oflags: number) =>
      parseSpawnRequestJson(
        encoder.encode(
          JSON.stringify({
            executable: "/bin/tool",
            argv: ["tool"],
            env: {},
            cwd: "/",
            job: 0,
            exactDescriptors: true,
            fileActions: [{ kind: "open", fd: 5, path: "/dir", oflags, mode: 0o777 }],
          }),
        ),
        new DescriptorTable(),
      ).fileActions?.[0]
    expect(
      parse(
        POSIX_O_PATH |
          POSIX_O_RDONLY |
          POSIX_O_CREAT |
          POSIX_O_TRUNC |
          POSIX_O_NONBLOCK |
          POSIX_O_DIRECTORY |
          POSIX_O_CLOEXEC,
      ),
    ).toEqual({
      kind: "open",
      targetFd: 5,
      path: "/dir",
      options: { access: OpenAccess.PATH, directory: true },
      cloexec: true,
      nonBlock: false,
    })
    expect(parse(POSIX_O_EXEC | POSIX_O_NOFOLLOW)).toMatchObject({
      options: { access: OpenAccess.PATH, noFollow: true },
      cloexec: false,
    })
  })

  test("a spawned child's O_PATH file action names a FIFO without opening it", async () => {
    const h = await createExactOwnerHarness()
    cleanup.push(() => h.dispose())
    await mkfifo(h.parentVfs, "/fifo")
    const rootKfd = await h.parentVfs.open("/", { access: OpenAccess.READ, directory: true })
    const childPid = await h.submitSpawn(
      exactRootSpawnRequest(rootKfd, {
        stageActions: [
          {
            kind: "open",
            targetFd: 5,
            path: "/fifo",
            options: { access: OpenAccess.PATH },
            cloexec: false,
            nonBlock: false,
          },
        ],
      }),
    )
    expect(childPid).toBeGreaterThan(0)
    const payload = h.payloads.at(-1)!
    const binding = payload.transport.bindings.find((entry) => entry.fd === 5)!
    expect(binding.rightsBase & OPEN_AND_IO_RIGHTS).toBe(0n)
    const resource = payload.transport.resources[binding.reference] as { readonly kernelFd: number }
    expect(resource).toMatchObject({ resource: NodeKinds.PATH })
    const child = h.processTable.getProcess(payload.contextKey)!
    const entry = child.fds.require(resource.kernelFd)
    expect(entry.ofd.resource.kind).toBe(OfdResourceKind.PATH)
    expect(child.fds.describe(resource.kernelFd)).toMatchObject({ kind: SlotKind.PATH })
  })

  test("a fork child's table holds the parent's path-only description", async () => {
    const h = await createExactOwnerHarness()
    cleanup.push(() => h.dispose())
    await mkfifo(h.parentVfs, "/fifo")
    const kfd = await h.parentVfs.open("/fifo", { access: OpenAccess.PATH })
    const parent = h.processTable.requireProcess(100)
    expect(parent.fds.describe(kfd)).toMatchObject({ kind: SlotKind.PATH })
    const { childContextKey } = h.processTable.enterForkChild(100, parent.incarnation, 900, 7002, 1)
    const child = h.processTable.requireProcess(childContextKey)
    const entry = child.fds.require(kfd)
    expect(entry.ofd.resource.kind).toBe(OfdResourceKind.PATH)
    expect(entry.ofd).toBe(parent.fds.require(kfd).ofd)
  })

  test("the kernel keeps no status flags on a path-only description", async () => {
    const h = await createExactOwnerHarness()
    cleanup.push(() => h.dispose())
    await mkfifo(h.parentVfs, "/fifo")
    const kfd = await h.parentVfs.open("/fifo", { access: OpenAccess.PATH, nonBlock: true })
    const ofd = h.processTable.requireProcess(100).fds.require(kfd).ofd
    expect(ofd.resource.kind).toBe(OfdResourceKind.PATH)
    expect({ nonBlock: ofd.nonBlock, append: ofd.append }).toEqual({
      nonBlock: false,
      append: false,
    })
  })

  test("a path-only description's /proc fd link names the inode's path", async () => {
    const h = await createExactOwnerHarness()
    cleanup.push(() => h.dispose())
    await mkfifo(h.parentVfs, "/fifo")
    const kfd = await h.parentVfs.open("/fifo", { access: OpenAccess.PATH })
    const ofd = h.processTable.requireProcess(100).fds.require(kfd).ofd
    const text = await descriptorLinkText(ofd.resource, {
      openFilePath: async () => encodePathBytes("/fifo"),
      memfdName: () => undefined,
      ttyTable: undefined,
    })
    expect(new TextDecoder().decode(text)).toBe("/fifo")
  })
})
