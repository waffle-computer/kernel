import { describe, expect, test } from "bun:test"
import {
  EACCES,
  EEXIST,
  EINVAL,
  EIO,
  ELOOP,
  ENOENT,
  ENOSYS,
  ENOTDIR,
  ENOTSUP,
  ENXIO,
  EPERM,
  EROFS,
  SUCCESS,
} from "../core/control/errno.ts"
import { capturedCooperativePath } from "../core/embedder-paths.js"
import { FDFLAG_APPEND, FDFLAG_DSYNC, FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { ReservedDevice, TtyDeviceKind } from "../core/filesystem.js"
import { NodeKinds } from "../core/node-kinds.js"
import { DEFAULT_ROOT_PTY_CAPACITY, MAX_PTYS_HARD } from "../core/tty-table-boot.js"
import {
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_FILESTAT_SET_MODE,
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_PATH_OPEN,
  RIGHTS_ALL,
} from "../core/rights.js"
import { Wasi } from "../core/wasi.js"
import {
  FT_CHAR,
  O_CLOEXEC,
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
  O_NOCTTY,
  O_PATH,
  type TtyDevices,
} from "../core/wasi/constants.js"
import { installLibcProfile } from "../core/wasi/libc-profile.js"
import { ProcessError } from "../proc/types.js"
import type { TtyCaller } from "../proc/tty/caller.js"
import { TtyController } from "../proc/tty/controller.js"
import {
  createOwnerTtyTransport,
  encodeOwnerTtySetMode,
  type TtyEndpoint,
  TtyWait,
} from "../proc/tty/endpoint.js"
import {
  allocateTtyTable,
  TTY_GROUP_ID,
  TtyIoctl,
  TtyTableView,
  TtyTableWriter,
} from "../proc/tty/table.js"
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js"
import { TestVfs } from "./vfs-test-fs.js"

const ROOT = 3
const PATH_AT = 128
const OUT_AT = 1024
const STAT_AT = 2048
const IO_AT = 3072
/** The libc profile's 96-byte extended filestat and its mode, uid and gid words. */
const EXT_STAT_BYTES = 96
const EXT_MODE_OFFSET = 68
const EXT_UID_OFFSET = 72
const EXT_GID_OFFSET = 76
const LOOKUP_FOLLOW = 1
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const preview1Mod = guestModule("wasi_snapshot_preview1", [
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
  { name: "fd_close", parameters: ["i32"] },
  { name: "fd_fdstat_get", parameters: ["i32", "i32"] },
  { name: "fd_fdstat_set_flags", parameters: ["i32", "i32"] },
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
  { name: "path_filestat_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "path_symlink", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
])

const runtimeFsMod = guestModule("runtime_fs", [
  {
    name: "path_open_mode",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32", "i32"],
  },
  {
    name: "path_open_cooperative",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i64", "i32"],
  },
  { name: "fd_filestat_ext", parameters: ["i32", "i32", "i32"] },
  { name: "path_filestat_ext", parameters: ["i32", "i32", "i32", "i32", "i32", "i32"] },
  { name: "path_filestat_set_mode", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "fd_filestat_set_mode", parameters: ["i32", "i32"] },
])

function makeCaller(overrides: Partial<TtyCaller> = {}): TtyCaller {
  return {
    imageKey: 1,
    holder: overrides.imageKey ?? 1,
    pid: 10,
    logicalPid: 10,
    pgid: 10,
    sid: 10,
    uid: 1000,
    gid: 1000,
    ...overrides,
  }
}

function createDirectTtyDevices(
  controller: TtyController,
  table: SharedArrayBuffer,
  caller: TtyCaller,
): TtyDevices {
  const view = new TtyTableView(table)
  const direct = createOwnerTtyTransport(view, () => {
    throw new Error("unused owner lane runner")
  })
  const transport = {
    table: view,
    read: (endpointId: number, maxBytes: number, wait: TtyWait) => {
      const op = controller.read(caller, endpointId, maxBytes, wait === TtyWait.NONBLOCK)
      if (op.kind !== "done") throw new Error("unexpected parked read")
      return { result: op.result, payload: op.payload ?? new Uint8Array(0) }
    },
    write: (endpointId: number, bytes: Uint8Array, wait: TtyWait) => {
      const op = controller.write(caller, endpointId, bytes, wait === TtyWait.NONBLOCK)
      if (op.kind !== "done") throw new Error("unexpected parked write")
      return op.result
    },
    ioctl: (endpointId: number, request: number, argInt: number, payload: Uint8Array) => {
      const op = controller.ioctl(caller, endpointId, request, argInt, payload)
      if (op.kind !== "done") throw new Error("unexpected parked ioctl")
      return { result: op.result, payload: op.payload ?? new Uint8Array(0) }
    },
    abandonRead: () => controller.abandonRead(caller),
    close: (endpointId: number) => {
      controller.closeHold(caller.imageKey, endpointId)
    },
    allocateFdflags: direct.allocateFdflags,
    wrapEndpoint: (info: Parameters<typeof direct.wrapEndpoint>[0], flags: number) => {
      const wrapped = direct.wrapEndpoint(info, flags)
      // Rebind transport so direct read/write/ioctl/close talk to the in-process TtyController.
      return new (wrapped.constructor as typeof TtyEndpoint)(
        info.slot,
        info.generation,
        info.endpointId,
        info.role,
        transport,
        wrapped.fdflagsBuffer,
        0,
        info.viaCtty === true,
      )
    },
  }
  const errnoOf = <T>(request: () => T): T | number => {
    try {
      return request()
    } catch (error) {
      if (error instanceof ProcessError) return error.errno
      throw error
    }
  }
  return {
    open: (device, flags) =>
      errnoOf(() => {
        if (device.kind === "ptmx") {
          return transport.wrapEndpoint(controller.openPtmx(caller, flags), flags)
        }
        if (device.kind === "tty") {
          return transport.wrapEndpoint(controller.openControllingTty(caller, flags), flags)
        }
        return transport.wrapEndpoint(
          controller.openSlaveBySlot(caller, device.slot, device.generation, flags),
          flags,
        )
      }),
    setMode: (device, mode) =>
      errnoOf(() => {
        // Encode the owner request as the Worker transport does, so its field checks apply.
        encodeOwnerTtySetMode(device.slot, device.generation, mode)
        controller.setSlaveMode(caller, device.slot, device.generation, mode)
        return SUCCESS
      }),
  }
}

function createHarness(caller = makeCaller(), capacity?: number) {
  const table = allocateTtyTable(undefined, capacity)
  const controller = new TtyController(table)
  const fs = new TestVfs({ ttyTable: table, uid: caller.uid, groups: caller.groups ?? [] })
  const memory = new WebAssembly.Memory({ initial: 4 })
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: { "/": "/" },
    namespaces: { env: { memory } },
    ttyDevices: createDirectTtyDevices(controller, table, caller),
    stdout() {},
    stderr() {},
    sleep() {},
  })
  installLibcProfile(wasi)
  const p1 = new WebAssembly.Instance(preview1Mod, wasi.imports(preview1Mod))
  const rfs = new WebAssembly.Instance(runtimeFsMod, wasi.imports(runtimeFsMod))
  wasi.start(p1)
  const bytes = new Uint8Array(memory.buffer)
  const view = new DataView(memory.buffer)
  const putStr = (s: string, at = PATH_AT) => {
    const encoded = encoder.encode(s)
    bytes.set(encoded, at)
    return encoded.length
  }
  const p1Call = (name: string, ...args: (number | bigint)[]) => guestFunction(p1, name)(...args)
  const rfsCall = (name: string, ...args: (number | bigint)[]) => guestFunction(rfs, name)(...args)
  const openP1 = (
    path: string,
    opts: {
      dirfd?: number
      dirflags?: number
      oflags?: number
      rights?: bigint
      inheriting?: bigint
      fdflags?: number
    } = {},
  ) => {
    const len = putStr(path)
    const err = p1Call(
      "path_open",
      opts.dirfd ?? ROOT,
      opts.dirflags ?? 1,
      PATH_AT,
      len,
      opts.oflags ?? 0,
      opts.rights ?? RIGHTS_ALL,
      opts.inheriting ?? 0n,
      opts.fdflags ?? 0,
      OUT_AT,
    )
    return { err, fd: view.getUint32(OUT_AT, true) }
  }
  const openMode = (
    path: string,
    opts: {
      dirfd?: number
      dirflags?: number
      oflags?: number
      rights?: bigint
      fdflags?: number
    } = {},
  ) => {
    const len = putStr(path)
    const err = rfsCall(
      "path_open_mode",
      opts.dirfd ?? ROOT,
      opts.dirflags ?? 1,
      PATH_AT,
      len,
      opts.oflags ?? 0,
      opts.rights ?? RIGHTS_ALL,
      0n,
      opts.fdflags ?? 0,
      0o666,
      OUT_AT,
    )
    return { err, fd: view.getUint32(OUT_AT, true) }
  }
  const openCoop = (
    path: string,
    opts: { dirflags?: number; oflags?: number; rights?: bigint; fdflags?: number } = {},
  ) => {
    const len = putStr(path)
    const err = rfsCall(
      "path_open_cooperative",
      ROOT,
      opts.dirflags ?? 1,
      PATH_AT,
      len,
      opts.oflags ?? 0,
      opts.rights ?? RIGHTS_ALL,
      0n,
      opts.fdflags ?? 0,
      -1n,
      OUT_AT,
    )
    return { err, tag: view.getUint32(OUT_AT, true), fd: view.getUint32(OUT_AT + 4, true) }
  }
  const writeFd = (fd: number, text: string) => {
    const data = encoder.encode(text)
    bytes.set(data, IO_AT + 32)
    view.setUint32(IO_AT, IO_AT + 32, true)
    view.setUint32(IO_AT + 4, data.length, true)
    const err = p1Call("fd_write", fd, IO_AT, 1, IO_AT + 16)
    return { err, n: view.getUint32(IO_AT + 16, true) }
  }
  const readFd = (fd: number, cap = 64) => {
    view.setUint32(IO_AT, IO_AT + 32, true)
    view.setUint32(IO_AT + 4, cap, true)
    const err = p1Call("fd_read", fd, IO_AT, 1, IO_AT + 16)
    const n = view.getUint32(IO_AT + 16, true)
    return { err, text: decoder.decode(bytes.subarray(IO_AT + 32, IO_AT + 32 + n)) }
  }
  const pathStat = (path: string) => {
    const len = putStr(path)
    const err = p1Call("path_filestat_get", ROOT, 1, PATH_AT, len, STAT_AT)
    return {
      err,
      dev: view.getBigUint64(STAT_AT, true),
      ino: view.getBigUint64(STAT_AT + 8, true),
      filetype: bytes[STAT_AT + 16]!,
      atime: view.getBigUint64(STAT_AT + 40, true),
      mtime: view.getBigUint64(STAT_AT + 48, true),
      ctime: view.getBigUint64(STAT_AT + 56, true),
    }
  }
  const fdStat = (fd: number) => {
    const err = p1Call("fd_filestat_get", fd, STAT_AT)
    return {
      err,
      dev: view.getBigUint64(STAT_AT, true),
      ino: view.getBigUint64(STAT_AT + 8, true),
      filetype: bytes[STAT_AT + 16]!,
      atime: view.getBigUint64(STAT_AT + 40, true),
      mtime: view.getBigUint64(STAT_AT + 48, true),
      ctime: view.getBigUint64(STAT_AT + 56, true),
    }
  }
  const ownership = (err: number) => ({
    err,
    mode: view.getUint32(STAT_AT + EXT_MODE_OFFSET, true),
    uid: view.getUint32(STAT_AT + EXT_UID_OFFSET, true),
    gid: view.getUint32(STAT_AT + EXT_GID_OFFSET, true),
  })
  const pathOwnership = (path: string) =>
    ownership(rfsCall("path_filestat_ext", ROOT, 1, PATH_AT, putStr(path), STAT_AT, EXT_STAT_BYTES))
  const fdOwnership = (fd: number) =>
    ownership(rfsCall("fd_filestat_ext", fd, STAT_AT, EXT_STAT_BYTES))
  const chmod = (path: string, mode: number) =>
    rfsCall("path_filestat_set_mode", ROOT, PATH_AT, putStr(path), LOOKUP_FOLLOW, mode)
  const fchmod = (fd: number, mode: number) => rfsCall("fd_filestat_set_mode", fd, mode)
  const fdFdstat = (fd: number) => {
    const err = p1Call("fd_fdstat_get", fd, STAT_AT)
    return {
      err,
      filetype: bytes[STAT_AT]!,
      fdflags: view.getUint16(STAT_AT + 2, true),
      rightsBase: view.getBigUint64(STAT_AT + 8, true),
    }
  }
  return {
    table,
    controller,
    fs,
    wasi,
    p1Call,
    rfsCall,
    openP1,
    openMode,
    openCoop,
    writeFd,
    readFd,
    pathStat,
    fdStat,
    fdFdstat,
    pathOwnership,
    fdOwnership,
    chmod,
    fchmod,
    putStr,
    close() {
      wasi.descriptors.dispose()
      fs.close()
      controller.dispose()
    },
  }
}

function unlockMaster(wasi: Wasi, masterFd: number): number {
  const endpoint = wasi.descriptors.get(masterFd)!.resource as TtyEndpoint
  expect(endpoint.ioctl(TtyIoctl.TIOCSPTLCK, 0).result).toBe(0)
  const ptn = endpoint.ioctl(TtyIoctl.TIOCGPTN, 0)
  expect(ptn.result).toBe(0)
  return new DataView(ptn.payload.buffer, ptn.payload.byteOffset, 4).getUint32(0, true)
}

describe("devfs TTY device-open boundary", () => {
  test("Preview 1, path_open_mode, and path_open_cooperative converge on ttyDevices.open with zero VFS handles retained", () => {
    const h = createHarness()
    try {
      const retainedHandles = new Set<number>()
      const origRetain = h.fs.retain.bind(h.fs)
      const origRelease = h.fs.release.bind(h.fs)
      h.fs.retain = (handle, intent) => {
        retainedHandles.add(handle)
        return origRetain(handle, intent)
      }
      h.fs.release = (handle) => {
        retainedHandles.delete(handle)
        return origRelease(handle)
      }

      const m1 = h.openP1("dev/ptmx")
      expect(m1.err).toBe(SUCCESS)
      expect(retainedHandles.size).toBe(0)
      expect(h.wasi.descriptors.get(m1.fd)!.resource.kind).toBe("terminal")
      const slot1 = unlockMaster(h.wasi, m1.fd)
      expect(slot1).toBe(0)

      // Verify stat and fstat agree and report character device with isatty rights.
      const ptmxPath = h.pathStat("dev/ptmx")
      const ptmxFd = h.fdStat(m1.fd)
      expect(ptmxPath.err).toBe(SUCCESS)
      expect(ptmxPath.filetype).toBe(FT_CHAR)
      expect(ptmxFd.filetype).toBe(FT_CHAR)
      expect(ptmxFd.ino).toBe(ptmxPath.ino)
      // One devfs device whichever way the node is reached.
      expect(ptmxFd.dev).toBe(ptmxPath.dev)
      expect(ptmxPath.dev).toBe(BigInt(ReservedDevice.DEVFS))
      expect(ptmxFd.atime).toBeGreaterThan(0n)
      expect(ptmxFd.atime).toBe(ptmxPath.atime)
      expect(ptmxFd.mtime).toBe(ptmxPath.mtime)
      expect(ptmxFd.ctime).toBe(ptmxPath.ctime)

      const m1Fdstat = h.fdFdstat(m1.fd)
      expect(m1Fdstat.filetype).toBe(FT_CHAR)
      expect(m1Fdstat.rightsBase & (RIGHT_FD_SEEK | RIGHT_FD_TELL)).toBe(0n)
      expect(m1Fdstat.rightsBase & RIGHT_FD_READ).toBe(RIGHT_FD_READ)
      expect(m1Fdstat.rightsBase & RIGHT_FD_WRITE).toBe(RIGHT_FD_WRITE)

      // Open /dev/pts/0 via all three open paths.
      const sP1 = h.openP1("dev/pts/0", { rights: RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET })
      expect(sP1.err).toBe(SUCCESS)
      const sMode = h.openMode("dev/pts/0", { oflags: O_NOCTTY })
      expect(sMode.err).toBe(SUCCESS)
      const sCoop = h.openCoop("dev/pts/0", { oflags: O_NOCTTY })
      expect(sCoop.err).toBe(SUCCESS)
      expect(sCoop.tag).toBe(0)
      expect(retainedHandles.size).toBe(0)
      expect(h.wasi.descriptors.get(sCoop.fd)!.resource.kind).toBe("terminal")

      // Read-only open honors caller rights subset.
      const sP1Fdstat = h.fdFdstat(sP1.fd)
      expect(sP1Fdstat.rightsBase & RIGHT_FD_READ).toBe(RIGHT_FD_READ)
      expect(sP1Fdstat.rightsBase & RIGHT_FD_WRITE).toBe(0n)
      expect(sP1Fdstat.rightsBase & (RIGHT_FD_SEEK | RIGHT_FD_TELL)).toBe(0n)

      // fstat(slave) agrees with stat("/dev/pts/0").
      const ptsPath = h.pathStat("dev/pts/0")
      const ptsFd = h.fdStat(sMode.fd)
      expect(ptsPath.err).toBe(SUCCESS)
      expect(ptsPath.filetype).toBe(FT_CHAR)
      expect(ptsFd.filetype).toBe(FT_CHAR)
      expect(ptsFd.ino).toBe(ptsPath.ino)
      expect(ptsFd.dev).toBe(ptsPath.dev)
      expect(ptsPath.dev).toBe(BigInt(ReservedDevice.DEVFS))
      expect(ptsFd.atime).toBeGreaterThan(0n)
      expect(ptsFd.atime).toBe(ptsPath.atime)
      expect(ptsFd.mtime).toBe(ptsPath.mtime)
      expect(ptsFd.ctime).toBe(ptsPath.ctime)

      // Full-duplex I/O over opened descriptors.
      expect(h.writeFd(m1.fd, "hello\n").err).toBe(SUCCESS)
      expect(h.readFd(sP1.fd)).toEqual({ err: SUCCESS, text: "hello\n" })
      expect(h.writeFd(sCoop.fd, "ok").err).toBe(SUCCESS)
      // Master receives echoed "hello\r\n" + slave write "ok".
      expect(h.readFd(m1.fd).text).toContain("ok")

      // Open /dev/ptmx via path_open_mode and path_open_cooperative too.
      const m2 = h.openMode("dev/ptmx")
      const m3 = h.openCoop("dev/ptmx")
      expect(m2.err).toBe(SUCCESS)
      expect(m3.err).toBe(SUCCESS)
      expect(m3.tag).toBe(0)
      expect(retainedHandles.size).toBe(0)

      // Closing master removes /dev/pts/0 from stat and open.
      expect(h.p1Call("fd_close", sP1.fd)).toBe(SUCCESS)
      expect(h.p1Call("fd_close", sMode.fd)).toBe(SUCCESS)
      expect(h.p1Call("fd_close", sCoop.fd)).toBe(SUCCESS)
      expect(h.p1Call("fd_close", m1.fd)).toBe(SUCCESS)
      expect(h.pathStat("dev/pts/0").err).toBe(ENOENT)
      expect(h.openP1("dev/pts/0").err).toBe(ENOENT)
      expect(h.openMode("dev/pts/0").err).toBe(ENOENT)
      expect(h.openCoop("dev/pts/0").err).toBe(ENOENT)
      expect(h.p1Call("fd_close", m2.fd)).toBe(SUCCESS)
      expect(h.p1Call("fd_close", m3.fd)).toBe(SUCCESS)
    } finally {
      h.close()
    }
  })

  test("a marked terminal and its alias each keep their requested close-on-exec flag", () => {
    const h = createHarness()
    try {
      const master = h.openMode("dev/ptmx", { oflags: O_NOCTTY | O_CLOEXEC })
      expect(master.err).toBe(SUCCESS)
      expect(h.wasi.descriptors.closeOnExec(master.fd)).toBe(true)
      const path = `dev/fd/${master.fd}`
      const plain = h.openMode(path, { rights: RIGHT_FD_READ })
      const marked = h.openMode(path, { rights: RIGHT_FD_READ, oflags: O_CLOEXEC })
      expect([plain.err, marked.err]).toEqual([SUCCESS, SUCCESS])
      expect(h.wasi.descriptors.closeOnExec(plain.fd)).toBe(false)
      expect(h.wasi.descriptors.closeOnExec(marked.fd)).toBe(true)
      expect(h.wasi.descriptors.closeOnExec(master.fd)).toBe(true)
    } finally {
      h.close()
    }
  })

  test("O_NOCTTY, /dev/tty, locked peer, symlinks, dirfd-relative opens, and flag errors", () => {
    const h = createHarness()
    try {
      // No controlling terminal yet -> /dev/tty returns ENXIO on every path.
      expect(h.openP1("dev/tty").err).toBe(ENXIO)
      expect(h.openMode("dev/tty").err).toBe(ENXIO)
      expect(h.openCoop("dev/tty").err).toBe(ENXIO)

      const m = h.openP1("dev/ptmx")
      expect(m.err).toBe(SUCCESS)

      // A locked slave fails EIO on every path, as Linux's pty_open does.
      expect(h.openP1("dev/pts/0").err).toBe(EIO)
      expect(h.openMode("dev/pts/0").err).toBe(EIO)
      expect(h.openCoop("dev/pts/0").err).toBe(EIO)

      unlockMaster(h.wasi, m.fd)

      // Preview 1 rejects O_NOCTTY bit (16); path_open_mode & cooperative honor it.
      expect(h.openP1("dev/pts/0", { oflags: O_NOCTTY }).err).toBe(EINVAL)
      const sNoctty1 = h.openMode("dev/pts/0", { oflags: O_NOCTTY })
      expect(sNoctty1.err).toBe(SUCCESS)
      expect(h.openP1("dev/tty").err).toBe(ENXIO)
      const sNoctty2 = h.openCoop("dev/pts/0", { oflags: O_NOCTTY, fdflags: FDFLAG_NONBLOCK })
      expect(sNoctty2.err).toBe(SUCCESS)
      expect(h.fdFdstat(sNoctty2.fd).fdflags & FDFLAG_NONBLOCK).toBe(FDFLAG_NONBLOCK)
      expect(h.openP1("dev/tty").err).toBe(ENXIO)

      // O_NOCTTY on non-TTY virtual /dev/null via path_open_mode still succeeds.
      const nullFd = h.openMode("dev/null", { oflags: O_NOCTTY })
      expect(nullFd.err).toBe(SUCCESS)
      expect(h.p1Call("fd_close", nullFd.fd)).toBe(SUCCESS)

      // Open /dev/pts/0 without O_NOCTTY -> acquires controlling terminal -> /dev/tty opens!
      const sCtty = h.openMode("dev/pts/0")
      expect(sCtty.err).toBe(SUCCESS)
      const ttyP1 = h.openP1("dev/tty")
      const ttyMode = h.openMode("dev/tty")
      const ttyCoop = h.openCoop("dev/tty")
      expect(ttyP1.err).toBe(SUCCESS)
      expect(ttyMode.err).toBe(SUCCESS)
      expect(ttyCoop.err).toBe(SUCCESS)
      // stat("/dev/tty") and fstat(open("/dev/tty")) agree on inode (7) and mode (0666).
      const ttyPathStat = h.pathStat("dev/tty")
      const ttyFdStat = h.fdStat(ttyP1.fd)
      expect(ttyPathStat.err).toBe(SUCCESS)
      expect(ttyFdStat.err).toBe(SUCCESS)
      expect(ttyFdStat.filetype).toBe(FT_CHAR)
      expect(ttyFdStat.ino).toBe(ttyPathStat.ino)
      expect(ttyFdStat.dev).toBe(ttyPathStat.dev)
      expect(ttyPathStat.dev).toBe(BigInt(ReservedDevice.DEVFS))
      expect(ttyFdStat.ino).toBe(7n)
      expect(ttyFdStat.atime).toBeGreaterThan(0n)
      expect(ttyFdStat.atime).toBe(ttyPathStat.atime)
      expect(ttyFdStat.mtime).toBe(ttyPathStat.mtime)
      expect(ttyFdStat.ctime).toBe(ttyPathStat.ctime)
      expect(h.writeFd(ttyCoop.fd, "via-tty").err).toBe(SUCCESS)
      expect(h.readFd(m.fd).text).toContain("via-tty")

      // Symlink to /dev/tty and /dev/pts/0 (followed vs O_NOFOLLOW).
      const targetLen = h.putStr("/dev/tty", PATH_AT)
      const linkLen = h.putStr("link-tty", PATH_AT + 64)
      expect(h.p1Call("path_symlink", PATH_AT, targetLen, ROOT, PATH_AT + 64, linkLen)).toBe(
        SUCCESS,
      )
      expect(h.openP1("link-tty", { dirflags: 0 }).err).toBe(ELOOP)
      expect(h.openCoop("link-tty", { dirflags: 0 }).err).toBe(ELOOP)
      const viaLinkP1 = h.openP1("link-tty", { dirflags: 1 })
      const viaLinkCoop = h.openCoop("link-tty", { dirflags: 1 })
      expect(viaLinkP1.err).toBe(SUCCESS)
      expect(viaLinkCoop.err).toBe(SUCCESS)

      // Dirfd-relative open from /dev and /dev/pts.
      const devDir = h.openP1("dev", {
        oflags: O_DIRECTORY,
        rights: RIGHT_PATH_OPEN | RIGHTS_ALL,
        inheriting: RIGHTS_ALL,
      })
      expect(devDir.err).toBe(SUCCESS)
      const relPts = h.openP1("pts/0", { dirfd: devDir.fd })
      expect(relPts.err).toBe(SUCCESS)
      const ptsDir = h.openP1("pts", {
        dirfd: devDir.fd,
        oflags: O_DIRECTORY,
        rights: RIGHT_PATH_OPEN | RIGHTS_ALL,
        inheriting: RIGHTS_ALL,
      })
      expect(ptsDir.err).toBe(SUCCESS)
      const relZero = h.openMode("0", { dirfd: ptsDir.fd, oflags: O_NOCTTY })
      expect(relZero.err).toBe(SUCCESS)

      // O_CREAT|O_EXCL -> EEXIST, O_DIRECTORY -> ENOTDIR, trailing slash -> ENOTDIR, O_CREAT alone succeeds.
      expect(h.openP1("dev/pts/0", { oflags: O_CREAT | O_EXCL }).err).toBe(EEXIST)
      expect(h.openCoop("dev/pts/0", { oflags: O_CREAT | O_EXCL }).err).toBe(EEXIST)
      expect(h.openP1("dev/pts/0", { oflags: O_DIRECTORY }).err).toBe(ENOTDIR)
      expect(h.openCoop("dev/pts/0", { oflags: O_DIRECTORY }).err).toBe(ENOTDIR)
      expect(h.openP1("dev/pts/0/").err).toBe(ENOTDIR)
      expect(h.openCoop("dev/pts/0/").err).toBe(ENOTDIR)
      const withCreat = h.openP1("dev/pts/0", { oflags: O_CREAT })
      expect(withCreat.err).toBe(SUCCESS)

      for (const fd of [
        m.fd,
        sNoctty1.fd,
        sNoctty2.fd,
        sCtty.fd,
        ttyP1.fd,
        ttyMode.fd,
        ttyCoop.fd,
        viaLinkP1.fd,
        viaLinkCoop.fd,
        devDir.fd,
        relPts.fd,
        ptsDir.fd,
        relZero.fd,
        withCreat.fd,
      ]) {
        expect(h.p1Call("fd_close", fd)).toBe(SUCCESS)
      }
    } finally {
      h.close()
    }
  })

  test("root opens the /dev/pts/ptmx clone node like /dev/ptmx on every open path; others get EACCES", () => {
    const root = createHarness(makeCaller({ uid: 0, gid: 0 }))
    try {
      const opened = [
        root.openP1("dev/pts/ptmx"),
        root.openMode("dev/pts/ptmx", { oflags: O_NOCTTY }),
        root.openCoop("dev/pts/ptmx", { oflags: O_NOCTTY }),
      ]
      const slots = opened.map(({ err, fd }) => {
        expect(err).toBe(SUCCESS)
        expect(root.wasi.descriptors.get(fd)!.resource.kind).toBe("terminal")
        return unlockMaster(root.wasi, fd)
      })
      // Each open allocated a new pair, whose slave the listing and lookups now name.
      expect(slots).toEqual([0, 1, 2])
      for (const slot of slots) expect(root.pathStat(`dev/pts/${slot}`).err).toBe(SUCCESS)
      for (const { fd } of opened) expect(root.p1Call("fd_close", fd)).toBe(SUCCESS)
    } finally {
      root.close()
    }

    const user = createHarness()
    try {
      expect(user.openP1("dev/pts/ptmx").err).toBe(EACCES)
      expect(user.openMode("dev/pts/ptmx", { oflags: O_NOCTTY }).err).toBe(EACCES)
      expect(user.openCoop("dev/pts/ptmx", { oflags: O_NOCTTY }).err).toBe(EACCES)
      expect(new TtyTableView(user.table).readSlot(0).generation).toBe(0)
    } finally {
      user.close()
    }
  })

  test("root's path-only open of either multiplexer node allocates no terminal", () => {
    const root = createHarness(makeCaller({ uid: 0, gid: 0 }))
    try {
      for (const node of ["dev/ptmx", "dev/pts/ptmx"]) {
        const { err, fd } = root.openMode(node, { oflags: O_PATH })
        expect([node, err]).toEqual([node, SUCCESS])
        expect(root.wasi.descriptors.get(fd)!.resource.kind).toBe(NodeKinds.PATH)
        expect(root.pathStat("dev/pts/0").err).toBe(ENOENT)
        expect(root.p1Call("fd_close", fd)).toBe(SUCCESS)
      }
      // The first real open still takes the first slot.
      const { err, fd } = root.openMode("dev/pts/ptmx", { oflags: O_NOCTTY })
      expect(err).toBe(SUCCESS)
      expect(unlockMaster(root.wasi, fd)).toBe(0)
      expect(root.pathStat("dev/pts/0").err).toBe(SUCCESS)
      expect(root.p1Call("fd_close", fd)).toBe(SUCCESS)
    } finally {
      root.close()
    }
  })

  test("slave chmod and fchmod take an unsigned mode and keep only the mode bits", () => {
    const h = createHarness()
    try {
      const rights = RIGHTS_ALL | RIGHT_FD_FILESTAT_SET_MODE
      const m = h.openP1("dev/ptmx", { rights })
      unlockMaster(h.wasi, m.fd)
      const s = h.openP1("dev/pts/0", { rights, oflags: 0 })
      expect(s.err).toBe(SUCCESS)
      // Wasm passes mode_t as a signed i32, so a set high bit arrives negative.
      const HIGH_BIT = 0x8000_0000 | 0
      expect(h.chmod("dev/pts/0", HIGH_BIT | 0o600)).toBe(SUCCESS)
      expect(h.pathOwnership("dev/pts/0").mode).toBe(0o600)
      expect(h.fchmod(s.fd, HIGH_BIT | 0o640)).toBe(SUCCESS)
      expect(h.fdOwnership(s.fd).mode).toBe(0o640)
      for (const fd of [s.fd, m.fd]) expect(h.p1Call("fd_close", fd)).toBe(SUCCESS)
    } finally {
      h.close()
    }
  })

  test("chmod of /dev/console and fchmod of a console descriptor both change its backing slave", () => {
    const h = createHarness()
    try {
      const console = h.controller.openHostMaster(80, 24, {
        owner: { uid: 1000, gid: 1000 },
        console: true,
      })
      const rights = RIGHTS_ALL | RIGHT_FD_FILESTAT_SET_MODE
      const fd = h.openP1("dev/console", { rights }).fd
      expect(h.pathOwnership("dev/console").mode).toBe(0o620)

      expect(h.chmod("dev/console", 0o600)).toBe(SUCCESS)
      expect(h.pathOwnership("dev/console").mode).toBe(0o600)
      expect(h.fdOwnership(fd).mode).toBe(0o600)
      expect(h.pathOwnership(`dev/pts/${console.slot}`).mode).toBe(0o600)

      expect(h.fchmod(fd, 0o640)).toBe(SUCCESS)
      expect(h.pathOwnership("dev/console").mode).toBe(0o640)
      expect(h.p1Call("fd_close", fd)).toBe(SUCCESS)
    } finally {
      h.close()
    }

    // The console's owner rule is its slave's: another user may not change it either way.
    const stranger = createHarness(makeCaller({ uid: 3000, groups: [TTY_GROUP_ID] }))
    try {
      stranger.controller.openHostMaster(80, 24, { owner: { uid: 1000, gid: 1000 }, console: true })
      const rights = RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_SET_MODE
      const opened = stranger.openP1("dev/console", { rights })
      expect(opened.err).toBe(SUCCESS)
      expect(stranger.chmod("dev/console", 0o666)).toBe(EPERM)
      expect(stranger.fchmod(opened.fd, 0o666)).toBe(EPERM)
      expect(stranger.pathOwnership("dev/console").mode).toBe(0o620)
    } finally {
      stranger.close()
    }
  })

  test("slave chmod and fchmod reach the terminal owner; every terminal node is in the tty group", () => {
    const h = createHarness()
    try {
      // libc's open asks for the mode-setting right, which fchmod needs.
      const rights = RIGHTS_ALL | RIGHT_FD_FILESTAT_SET_MODE
      const m = h.openP1("dev/ptmx", { rights })
      expect(m.err).toBe(SUCCESS)
      unlockMaster(h.wasi, m.fd)
      // A session leader's first slave open without O_NOCTTY makes it the controlling terminal.
      const s = h.openP1("dev/pts/0", { rights })
      expect(s.err).toBe(SUCCESS)
      const ctty = h.openP1("dev/tty", { rights })
      expect(ctty.err).toBe(SUCCESS)

      const slaveOwnership = { mode: 0o620, uid: 1000, gid: TTY_GROUP_ID }
      expect(h.pathOwnership("dev/pts/0")).toEqual({ err: SUCCESS, ...slaveOwnership })
      expect(h.fdOwnership(s.fd)).toEqual({ err: SUCCESS, ...slaveOwnership })
      const deviceOwnership = { err: SUCCESS, mode: 0o666, uid: 0, gid: TTY_GROUP_ID }
      for (const path of ["dev/ptmx", "dev/tty"]) {
        expect(h.pathOwnership(path)).toEqual(deviceOwnership)
      }
      expect(h.fdOwnership(m.fd)).toEqual(deviceOwnership)
      expect(h.fdOwnership(ctty.fd)).toEqual(deviceOwnership)
      expect(h.pathOwnership("dev/pts/ptmx")).toEqual({ err: SUCCESS, mode: 0, uid: 0, gid: 0 })

      // The owner changes the mode by path and by descriptor; both views see it.
      expect(h.chmod("dev/pts/0", 0o600)).toBe(SUCCESS)
      expect(h.fdOwnership(s.fd).mode).toBe(0o600)
      expect(h.fchmod(s.fd, 0o640)).toBe(SUCCESS)
      expect(h.pathOwnership("dev/pts/0").mode).toBe(0o640)
      expect(new TtyTableView(h.table).readSlot(0).mode).toBe(0o640)

      // /dev/ptmx and /dev/tty stay read-only devfs nodes by path and by descriptor.
      expect(h.chmod("dev/ptmx", 0o600)).toBe(EROFS)
      expect(h.fchmod(m.fd, 0o600)).toBe(EROFS)
      expect(h.fchmod(ctty.fd, 0o600)).toBe(EROFS)

      // A stranger's slave: neither path nor descriptor lets a non-owner change it.
      const stranger = makeCaller({
        imageKey: 2,
        pid: 20,
        logicalPid: 20,
        pgid: 20,
        sid: 20,
        uid: 3000,
      })
      const foreign = h.controller.openPtmx(stranger, 0)
      h.controller.ioctl(stranger, foreign.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
      h.controller.setSlaveMode(stranger, foreign.slot, foreign.generation, 0o622)
      const foreignSlave = h.openP1("dev/pts/1", {
        rights: RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_SET_MODE,
      })
      expect(foreignSlave.err).toBe(SUCCESS)
      expect(h.chmod("dev/pts/1", 0o666)).toBe(EPERM)
      expect(h.fchmod(foreignSlave.fd, 0o666)).toBe(EPERM)
      expect(h.pathOwnership("dev/pts/1")).toEqual({
        err: SUCCESS,
        mode: 0o622,
        uid: 3000,
        gid: TTY_GROUP_ID,
      })
      for (const fd of [foreignSlave.fd, ctty.fd, s.fd, m.fd]) {
        expect(h.p1Call("fd_close", fd)).toBe(SUCCESS)
      }
    } finally {
      h.close()
    }
  })

  test("device-open permissions enforce mode/uid/gid across all 3 open paths and preserve 64-bit high-generation inodes", () => {
    const h = createHarness(makeCaller({ uid: 1000, gid: 1000, groups: [TTY_GROUP_ID] }))
    try {
      // Master owned by uid 2000; its slave belongs to the tty group (mode 0620 -> group
      // write-only, no group read), which the caller is a member of.
      const otherOwner = makeCaller({
        imageKey: 2,
        pid: 20,
        logicalPid: 20,
        pgid: 20,
        sid: 20,
        uid: 2000,
        gid: 1000,
      })
      const foreignMaster = h.controller.openPtmx(otherOwner, 0)
      h.controller.ioctl(
        otherOwner,
        foreignMaster.endpointId,
        TtyIoctl.TIOCSPTLCK,
        0,
        new Uint8Array(0),
      )

      // Caller (uid 1000, tty group member) has group write-only (0620): RDWR and RDONLY fail EACCES on all 3 paths!
      expect(h.openP1("dev/pts/0", { rights: RIGHT_FD_READ | RIGHT_FD_WRITE }).err).toBe(EACCES)
      expect(h.openMode("dev/pts/0", { rights: RIGHT_FD_READ | RIGHT_FD_WRITE }).err).toBe(EACCES)
      expect(h.openCoop("dev/pts/0", { rights: RIGHT_FD_READ | RIGHT_FD_WRITE }).err).toBe(EACCES)
      expect(h.openP1("dev/pts/0", { rights: RIGHT_FD_READ }).err).toBe(EACCES)
      expect(h.openMode("dev/pts/0", { rights: RIGHT_FD_READ }).err).toBe(EACCES)
      expect(h.openCoop("dev/pts/0", { rights: RIGHT_FD_READ }).err).toBe(EACCES)

      // Same-group WRONLY succeeds on all 3 paths!
      const wP1 = h.openP1("dev/pts/0", { rights: RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_GET })
      const wMode = h.openMode("dev/pts/0", { rights: RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_GET })
      const wCoop = h.openCoop("dev/pts/0", { rights: RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_GET })
      expect(wP1.err).toBe(SUCCESS)
      expect(wMode.err).toBe(SUCCESS)
      expect(wCoop.err).toBe(SUCCESS)
      expect(h.p1Call("fd_close", wP1.fd)).toBe(SUCCESS)
      expect(h.p1Call("fd_close", wMode.fd)).toBe(SUCCESS)
      expect(h.p1Call("fd_close", wCoop.fd)).toBe(SUCCESS)

      // Foreign owner (uid 3000, mode 0620) whose slave the caller is about to chmod first.
      const stranger = makeCaller({
        imageKey: 3,
        pid: 30,
        logicalPid: 30,
        pgid: 30,
        sid: 30,
        uid: 3000,
        gid: 3000,
      })
      const strangerMaster = h.controller.openPtmx(stranger, 0)
      h.controller.ioctl(
        stranger,
        strangerMaster.endpointId,
        TtyIoctl.TIOCSPTLCK,
        0,
        new Uint8Array(0),
      )
      // Only the owner changes the mode; once it drops group write, even WRONLY fails EACCES.
      expect(h.chmod("dev/pts/1", 0o600)).toBe(EPERM)
      h.controller.setSlaveMode(stranger, strangerMaster.slot, strangerMaster.generation, 0o600)
      expect(h.openP1("dev/pts/1", { rights: RIGHT_FD_WRITE }).err).toBe(EACCES)
      expect(h.openMode("dev/pts/1", { rights: RIGHT_FD_WRITE }).err).toBe(EACCES)
      expect(h.openCoop("dev/pts/1", { rights: RIGHT_FD_WRITE }).err).toBe(EACCES)

      // High-generation (> 2^21) 64-bit inode exactness: low slot bits must not round away!
      const highGen = 0x0030_0001
      const writer = new TtyTableWriter(h.table)
      writer.publish(5, {
        live: true,
        openable: true,
        locked: false,
        generation: highGen,
        uid: 1000,
        mode: 0o620,
        master: { readable: false, writable: true, hangup: false, nbytes: 0 },
        slave: { readable: false, writable: true, hangup: false, nbytes: 0 },
      })
      const expectedIno = (BigInt(highGen) << 32n) | 5n
      const hiStat = h.pathStat("dev/pts/5")
      expect(hiStat.err).toBe(SUCCESS)
      expect(hiStat.filetype).toBe(FT_CHAR)
      expect(hiStat.ino).toBe(expectedIno)

      // Verify TtyEndpoint.stat() produces the exact same 64-bit inode at high generation.
      const hiEndpoint = createOwnerTtyTransport(new TtyTableView(h.table), () => {
        throw new Error("unused")
      }).wrapEndpoint({ slot: 5, generation: highGen, endpointId: 99, role: "slave" }, 0)
      expect(hiEndpoint.stat().ino64).toBe(expectedIno)

      // Accepted FDFLAG_APPEND is preserved on the opened TTY endpoint, round-trips through
      // fd_fdstat_set_flags, allows toggling FDFLAG_NONBLOCK while keeping FDFLAG_APPEND, and
      // stays coherent across dup/shared open-description aliases.
      const appended = h.openP1("dev/ptmx", { fdflags: FDFLAG_APPEND | FDFLAG_NONBLOCK })
      expect(appended.err).toBe(SUCCESS)
      const appendedStat = h.fdFdstat(appended.fd)
      expect(appendedStat.err).toBe(SUCCESS)
      expect(appendedStat.fdflags).toBe(FDFLAG_APPEND | FDFLAG_NONBLOCK)
      const dupFd = h.wasi.descriptors.dup(appended.fd)
      expect(dupFd).toBeGreaterThanOrEqual(0)
      const sharedEndpoint = h.wasi.descriptors.get(appended.fd)!.resource as TtyEndpoint
      const aliasEndpoint = createOwnerTtyTransport(new TtyTableView(h.table), () => {
        throw new Error("unused")
      }).wrapEndpoint(
        {
          slot: sharedEndpoint.slot,
          generation: sharedEndpoint.generation,
          endpointId: sharedEndpoint.endpointId,
          role: "master",
        },
        0,
        sharedEndpoint.fdflagsBuffer,
      )

      expect(h.p1Call("fd_fdstat_set_flags", appended.fd, appendedStat.fdflags)).toBe(SUCCESS)
      expect(h.fdFdstat(appended.fd).fdflags).toBe(FDFLAG_APPEND | FDFLAG_NONBLOCK)
      expect(h.fdFdstat(dupFd).fdflags).toBe(FDFLAG_APPEND | FDFLAG_NONBLOCK)
      expect(aliasEndpoint.fdflags).toBe(FDFLAG_APPEND | FDFLAG_NONBLOCK)

      // Toggle NONBLOCK off while retaining APPEND, then back on, then clear both.
      expect(h.p1Call("fd_fdstat_set_flags", appended.fd, FDFLAG_APPEND)).toBe(SUCCESS)
      expect(h.fdFdstat(appended.fd).fdflags).toBe(FDFLAG_APPEND)
      expect(h.fdFdstat(dupFd).fdflags).toBe(FDFLAG_APPEND)
      expect(aliasEndpoint.fdflags).toBe(FDFLAG_APPEND)
      expect(h.p1Call("fd_fdstat_set_flags", dupFd, FDFLAG_APPEND | FDFLAG_NONBLOCK)).toBe(SUCCESS)
      expect(h.fdFdstat(appended.fd).fdflags).toBe(FDFLAG_APPEND | FDFLAG_NONBLOCK)
      expect(h.p1Call("fd_fdstat_set_flags", appended.fd, 0)).toBe(SUCCESS)
      expect(h.fdFdstat(dupFd).fdflags).toBe(0)
      expect(aliasEndpoint.fdflags).toBe(0)
      expect(h.p1Call("fd_fdstat_set_flags", appended.fd, FDFLAG_DSYNC)).toBe(ENOTSUP)
      expect(h.p1Call("fd_close", dupFd)).toBe(SUCCESS)
      expect(h.p1Call("fd_close", appended.fd)).toBe(SUCCESS)

      // Clearing the devices with setTtyDevices(undefined) disables new TTY opens even when
      // devices were supplied in the Wasi constructor.
      h.wasi.setTtyDevices(undefined)
      expect(h.openP1("dev/ptmx").err).toBe(ENOSYS)
      expect(h.openMode("dev/ptmx").err).toBe(ENOSYS)
      expect(h.openCoop("dev/ptmx").err).toBe(ENOSYS)
    } finally {
      h.close()
    }
  })

  test("guest path_open, path_open_mode, path_open_cooperative, and chmod succeed on slots >= 64 including reused three-digit slots", () => {
    const caller = makeCaller()
    const h = createHarness(caller, DEFAULT_ROOT_PTY_CAPACITY)
    try {
      const masters: Array<{ slot: number; generation: number; endpointId: number }> = []
      for (let slot = 0; slot < DEFAULT_ROOT_PTY_CAPACITY; slot++) {
        const master = h.controller.openPtmx(caller, 0)
        expect(master.slot).toBe(slot)
        h.controller.ioctl(caller, master.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
        masters.push(master)
      }

      const verifyGuestSlot = (slot: number, generation: number, mode: number) => {
        const path = `dev/pts/${slot}`
        const st = h.pathStat(path)
        expect(st.err).toBe(SUCCESS)
        expect(st.filetype).toBe(FT_CHAR)
        expect(st.ino).toBe((BigInt(generation) << 32n) | BigInt(slot))

        for (const opened of [h.openP1(path), h.openMode(path), h.openCoop(path)]) {
          expect(opened.err).toBe(SUCCESS)
          const tag = `slot-${slot}-g${generation}\n`
          const masterWrite = h.controller.write(
            caller,
            masters[slot]!.endpointId,
            encoder.encode(tag),
            false,
          )
          expect(masterWrite.kind).toBe("done")
          const read = h.readFd(opened.fd, 64)
          expect(read.err).toBe(SUCCESS)
          expect(read.text).toBe(tag)
          expect(h.p1Call("fd_close", opened.fd)).toBe(SUCCESS)
        }

        expect(h.chmod(path, mode)).toBe(SUCCESS)
        expect(h.pathOwnership(path).mode).toBe(mode)
      }

      for (const slot of [63, 64, 99, 100, 127, 255]) {
        verifyGuestSlot(slot, 1, 0o640)
      }

      // Close and reuse three-digit slot 100: generation increments, stale identity fails,
      // and all three guest open paths plus chmod work on the new generation.
      h.controller.closeHold(caller.imageKey, masters[100]!.endpointId)
      expect(h.openP1("dev/pts/100").err).toBe(ENOENT)
      const reused = h.controller.openPtmx(caller, 0)
      expect(reused.slot).toBe(100)
      expect(reused.generation).toBe(2)
      h.controller.ioctl(caller, reused.endpointId, TtyIoctl.TIOCSPTLCK, 0, new Uint8Array(0))
      masters[100] = reused
      expect(() => h.controller.openSlaveBySlot(caller, 100, 1, 0)).toThrow()
      verifyGuestSlot(100, 2, 0o600)

      // Slot at or above live table capacity fails ENOENT; embedder path validator caps at MAX_PTYS_HARD.
      expect(h.openP1("dev/pts/256").err).toBe(ENOENT)
      expect(
        capturedCooperativePath({
          kind: "tty-device",
          device: { kind: TtyDeviceKind.PTS, slot: MAX_PTYS_HARD - 1, generation: 1 },
        }),
      ).toEqual({
        kind: "tty-device",
        device: { kind: TtyDeviceKind.PTS, slot: MAX_PTYS_HARD - 1, generation: 1 },
      })
      expect(
        capturedCooperativePath({
          kind: "tty-device",
          device: { kind: TtyDeviceKind.PTS, slot: MAX_PTYS_HARD, generation: 1 },
        }),
      ).toBeUndefined()
    } finally {
      h.close()
    }
  })
})
