import { expect, test } from "bun:test"
import { statfsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  EBADF,
  EFAULT,
  EINVAL,
  EIO,
  ELOOP,
  ENOENT,
  ENOSYS,
  ENOTCAPABLE,
  ENOTDIR,
} from "../core/control/errno.js"
import { encodePathBytes } from "../core/path-bytes.js"
import { ExecutionUnwind } from "../core/unwind.js"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import type { TerminalReply } from "../vfs/transport/guest-client-encoding.js"
import { VfsGuestClient, type SyncWaitControl } from "../vfs/transport/guest-client.js"
import { StatFlagBit, VfsOpcode } from "../vfs/transport/lane-layout.js"
import { RIGHT_FD_FILESTAT_GET, RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { STATFS_RECORD_BYTES, SYSINFO_RECORD_BYTES } from "../core/wasi/system-records.js"
import { DevfsDriver } from "../vfs/devfs.js"
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import { statfsAt, statfsOpenFile } from "../vfs/engine-wasi-ops.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { LOAD_FRACTION_BITS } from "../vfs/kernel/proc-load.js"
import { encodeSysinfo } from "../vfs/kernel/sysinfo.js"
import { encodeStatfs, FsMagic, StatfsFlag, type FilesystemStatus } from "../vfs/kernel/statfs.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import {
  BLOCK_SIZE,
  NAME_MAX,
  ROOT_CALLER,
  type CallerContext,
  type FilesystemDriver,
} from "../vfs/types.js"
import {
  PROBE_MEMORY_BYTES,
  probeErrno,
  probeOk,
  runFdLinksProbe,
  type ProbeRecord,
  type LabelledStep,
  type Reg,
} from "./fixtures/fd-links-probe.js"
import { mountDefaultEphemeral } from "./fixtures/ephemeral-mounts.js"
import { inHost, mountHost, rejectsWith } from "./support/hostfs-harness.js"
import { makeHostScratch } from "./support/host-tree.js"
import { TestVfs } from "./vfs-test-fs.js"

const decoder = new TextDecoder()
const FILE_RIGHTS = RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_FILESTAT_GET
const READ_RIGHTS = RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET
const O_CREAT = 1
const PAGE_BYTES = 4096
const KIB = 1024
/** Linux's `sysinfo` loads carry sixteen fraction bits. */
const SYSINFO_LOAD_ONE = 2 ** 16
const U16_MASK = 0xffff
const U32_MAX = 0xffff_ffff
/** The memory-backed root's tmpfs budget (`vfs/worker/shared-fs-helpers.ts`). */
const MEMORY_ROOT_BYTES = 512 * 1024 * 1024

/** The fields of musl's wasm32 `struct statfs` a test compares. */
interface StatfsRecord {
  readonly type: number
  readonly bsize: number
  readonly blocks: bigint
  readonly bfree: bigint
  readonly bavail: bigint
  readonly files: bigint
  readonly ffree: bigint
  readonly fsid: bigint
  readonly namelen: number
  readonly frsize: number
  readonly flags: number
}

function decodeStatfs(bytes: Uint8Array): StatfsRecord {
  expect(bytes.byteLength).toBe(STATFS_RECORD_BYTES)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    type: view.getUint32(0, true),
    bsize: view.getUint32(4, true),
    blocks: view.getBigUint64(8, true),
    bfree: view.getBigUint64(16, true),
    bavail: view.getBigUint64(24, true),
    files: view.getBigUint64(32, true),
    ffree: view.getBigUint64(40, true),
    fsid: BigInt(view.getUint32(48, true)) | (BigInt(view.getUint32(52, true)) << 32n),
    namelen: view.getUint32(56, true),
    frsize: view.getUint32(60, true),
    flags: view.getUint32(64, true),
  }
}

/** The fields of Linux's 32-bit `struct sysinfo` a test compares. */
interface SysinfoRecord {
  readonly uptime: number
  readonly loads: readonly number[]
  readonly totalram: number
  readonly freeram: number
  readonly procs: number
  readonly memUnit: number
}

function decodeSysinfo(bytes: Uint8Array): SysinfoRecord {
  expect(bytes.byteLength).toBe(SYSINFO_RECORD_BYTES)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    uptime: view.getUint32(0, true),
    loads: [view.getUint32(4, true), view.getUint32(8, true), view.getUint32(12, true)],
    totalram: view.getUint32(16, true),
    freeram: view.getUint32(20, true),
    procs: view.getUint16(40, true),
    memUnit: view.getUint32(52, true),
  }
}

// --- Records -------------------------------------------------------------------------------------

test("encodeStatfs writes musl's wasm32 struct statfs with a split fsid and zero spare words", () => {
  const status: FilesystemStatus = {
    usage: {
      type: FsMagic.TMPFS,
      blockSize: BLOCK_SIZE,
      blocks: 100n,
      freeBlocks: 60n,
      availableBlocks: 50n,
      files: 1000n,
      freeFiles: 900n,
      nameMax: NAME_MAX,
    },
    fsid: 0x1_0000_0002n,
    flags: StatfsFlag.VALID | StatfsFlag.RDONLY,
  }
  const out = new Uint8Array(STATFS_RECORD_BYTES).fill(0xff)
  expect(encodeStatfs(status, out)).toBe(STATFS_RECORD_BYTES)
  expect(decodeStatfs(out)).toEqual({
    type: Number(FsMagic.TMPFS),
    bsize: BLOCK_SIZE,
    blocks: 100n,
    bfree: 60n,
    bavail: 50n,
    files: 1000n,
    ffree: 900n,
    fsid: 0x1_0000_0002n,
    namelen: NAME_MAX,
    frsize: BLOCK_SIZE,
    flags: StatfsFlag.VALID | StatfsFlag.RDONLY,
  })
  expect(out.subarray(68)).toEqual(new Uint8Array(STATFS_RECORD_BYTES - 68))
})

test("encodeSysinfo scales memory as 32-bit Linux does and keeps procs' low 16 bits", () => {
  const out = new Uint8Array(SYSINFO_RECORD_BYTES).fill(0xff)
  const one = 2 ** LOAD_FRACTION_BITS
  const large = {
    uptimeMs: 1001,
    loads: [one, one / 2, 0],
    totalBytes: 2 ** 32,
    freeBytes: 2 ** 31 + 100,
    tasks: U16_MASK + 3,
  }
  expect(encodeSysinfo(large, out)).toBe(SYSINFO_RECORD_BYTES)
  // 4 GiB does not fit in a 32-bit byte count, so memory is counted in pages.
  expect(decodeSysinfo(out)).toEqual({
    uptime: 2,
    loads: [SYSINFO_LOAD_ONE, SYSINFO_LOAD_ONE / 2, 0],
    totalram: 2 ** 32 / PAGE_BYTES,
    freeram: 2 ** 31 / PAGE_BYTES,
    procs: 2,
    memUnit: PAGE_BYTES,
  })
  expect(out.subarray(24, 40)).toEqual(new Uint8Array(16))
  expect(out.subarray(56)).toEqual(new Uint8Array(SYSINFO_RECORD_BYTES - 56))

  // A total that fits is reported in bytes, still rounded down to whole pages.
  const small = { ...large, uptimeMs: 3000, totalBytes: MEMORY_ROOT_BYTES + 100, freeBytes: 5000 }
  encodeSysinfo(small, out)
  expect(decodeSysinfo(out)).toMatchObject({
    uptime: 3,
    totalram: MEMORY_ROOT_BYTES,
    freeram: PAGE_BYTES,
    memUnit: 1,
  })
})

test("encodeSysinfo keeps doubling mem_unit past 16 TiB, where page counts stop fitting", () => {
  const out = new Uint8Array(SYSINFO_RECORD_BYTES)
  const idle = { uptimeMs: 0, loads: [0, 0, 0], tasks: 1 }
  const sixteenTiB = 2 ** 44
  encodeSysinfo({ ...idle, totalBytes: sixteenTiB - PAGE_BYTES, freeBytes: PAGE_BYTES }, out)
  expect(decodeSysinfo(out)).toMatchObject({
    totalram: U32_MAX,
    freeram: 1,
    memUnit: PAGE_BYTES,
  })
  encodeSysinfo({ ...idle, totalBytes: sixteenTiB, freeBytes: sixteenTiB / 2 }, out)
  expect(decodeSysinfo(out)).toMatchObject({
    totalram: 2 ** 31,
    freeram: 2 ** 30,
    memUnit: 2 * PAGE_BYTES,
  })
  encodeSysinfo({ ...idle, totalBytes: 2 ** 50, freeBytes: 2 ** 50 }, out)
  expect(decodeSysinfo(out)).toMatchObject({
    totalram: 2 ** 31,
    freeram: 2 ** 31,
    memUnit: 2 ** 19,
  })
})

// --- Filesystem engine ---------------------------------------------------------------------------

function engineStatfs(engine: VfsEngine, path: string): Promise<FilesystemStatus> {
  return statfsAt(engine, encodePathBytes(path), {
    follow: true,
    caller: ROOT_CALLER,
    cwd: undefined,
    rooted: true,
  })
}

test("each driver answers for its own filesystem, and the mount fills fsid and f_flags", async () => {
  const engine = new VfsEngine()
  const devfs = new DevfsDriver()
  await mountDefaultEphemeral(engine, { devfs })
  const scratch = new TmpfsDriver({ budget: engine.tmpfsBudget, rootMode: 0o755 })
  await engine.mount({ at: "/scratch", driver: scratch, createMountPoint: true, noexec: true })
  const frozen = new TmpfsDriver({ budget: engine.tmpfsBudget, rootMode: 0o755 })
  await engine.mount({ at: "/frozen", driver: frozen, createMountPoint: true, readOnly: true })

  const root = await engineStatfs(engine, "/")
  const budget = engine.tmpfsBudget
  expect(root.usage.type).toBe(FsMagic.TMPFS)
  expect(root.usage.blocks).toBe(BigInt(budget.maxBytes) / BigInt(BLOCK_SIZE))
  expect(root.usage.freeBlocks).toBe(BigInt(budget.available) / BigInt(BLOCK_SIZE))
  expect(root.usage.files).toBeGreaterThan(root.usage.freeFiles)
  expect(root.fsid).toBe((await engine.statPath("/")).dev)
  expect(root.flags).toBe(StatfsFlag.VALID)

  const dev = await engineStatfs(engine, "/dev/null")
  expect(dev.usage.type).toBe(FsMagic.TMPFS)
  expect(dev.fsid).toBe(devfs.devId)
  expect(dev.flags).toBe(StatfsFlag.VALID | StatfsFlag.RDONLY)
  const pts = await engineStatfs(engine, "/dev/pts")
  expect(pts.usage.type).toBe(FsMagic.DEVPTS)
  expect(pts.fsid).toBe(devfs.devId)

  expect((await engineStatfs(engine, "/scratch")).flags).toBe(StatfsFlag.VALID | StatfsFlag.NOEXEC)
  expect((await engineStatfs(engine, "/frozen")).flags).toBe(StatfsFlag.VALID | StatfsFlag.RDONLY)
  await rejectsWith(engineStatfs(engine, "/missing"), Errno.ENOENT)
})

test("statfs needs search permission on every directory it walks", async () => {
  const engine = new VfsEngine()
  await mountDefaultEphemeral(engine)
  await engine.chmodPath("/tmp", 0o700)
  const user: CallerContext = { ...ROOT_CALLER, uid: 1000, gid: 1000 }
  const asUser = statfsAt(engine, encodePathBytes("/tmp/anything"), {
    follow: true,
    caller: user,
    cwd: undefined,
    rooted: true,
  })
  await rejectsWith(asUser, Errno.EACCES)
  // Root searches any directory, so the same walk reaches the missing name.
  await rejectsWith(engineStatfs(engine, "/tmp/anything"), Errno.ENOENT)
})

test("Diskfs reports the same volume through paths, open files and a read-only bind", async () => {
  const engine = new VfsEngine()
  await mountDefaultEphemeral(engine)
  const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), {
    formatIfEmpty: true,
    autoGc: false,
  })
  const source = await engine.mount({
    at: "/disk",
    driver,
    createMountPoint: true,
    nodev: true,
    noexec: true,
  })
  const root = await engine.openRoot("/disk")
  const file = await root.open("note", { access: "readwrite", create: true })
  await file.write(new Uint8Array(BLOCK_SIZE).fill(7))
  await root.symlink("/tmp", "scratch")
  const bind = await engine.bindMount(root, "/ro", {
    createMountPoint: true,
    readOnly: true,
  })
  const directory = await engine.openPath("/disk", { access: "read", directory: true })
  const pathOnly = await engine.openPath("/ro/note", { access: "path" })
  try {
    const status = await engineStatfs(engine, "/disk")
    expect(status.flags).toBe(StatfsFlag.VALID | StatfsFlag.NODEV | StatfsFlag.NOEXEC)
    expect(status.fsid).toBe((await engine.statPath("/disk/note")).dev)
    expect(status.usage.blocks).toBe(BigInt(2 ** 31 / BLOCK_SIZE))
    const bytes = new Uint8Array(STATFS_RECORD_BYTES)
    encodeStatfs(status, bytes)
    expect(decoder.decode(bytes.subarray(0, 4))).toBe("WAFF")
    expect(decodeStatfs(bytes)).toMatchObject({
      flags: 0x2c,
      bsize: BLOCK_SIZE,
      frsize: BLOCK_SIZE,
      namelen: NAME_MAX,
      files: 0n,
      ffree: 0n,
    })
    expect(await statfsOpenFile(engine, directory)).toEqual(status)
    expect(await statfsOpenFile(engine, file)).toEqual(status)
    expect(await engineStatfs(engine, "/disk/note")).toEqual(status)
    expect(await engineStatfs(engine, "/disk/scratch")).toEqual(await engineStatfs(engine, "/tmp"))
    const link = encodePathBytes("/disk/scratch")
    const walk = { caller: ROOT_CALLER, cwd: undefined, follow: false, rooted: true }
    expect(await statfsAt(engine, link, walk)).toEqual(status)
    const restricted = await engineStatfs(engine, "/ro/note")
    expect(restricted).toEqual({
      ...status,
      flags: StatfsFlag.VALID | StatfsFlag.RDONLY | StatfsFlag.NODEV | StatfsFlag.NOEXEC,
    })
    encodeStatfs(restricted, bytes)
    expect(decodeStatfs(bytes).flags).toBe(0x2d)
    expect(await statfsOpenFile(engine, pathOnly)).toEqual(restricted)
    await rejectsWith(engine.openPath("/ro/note", { access: "write" }), Errno.EROFS)
    await rejectsWith(engineStatfs(engine, "/disk/absent"), Errno.ENOENT)
    await engine.chmodPath("/disk", 0o700)
    const caller = { ...ROOT_CALLER, uid: 1000, gid: 1000 }
    await rejectsWith(statfsAt(engine, link, { ...walk, caller }), Errno.EACCES)
    await root.unlink("note")
    expect(await statfsOpenFile(engine, file)).toEqual(await engineStatfs(engine, "/disk"))
  } finally {
    await pathOnly.close()
    await directory.close()
    await file.close()
    await root.close()
    await engine.unmount(bind.id)
    await engine.unmount(source.id)
  }
})

test("a detached descriptor keeps its Diskfs volume when another mount takes its path", async () => {
  const engine = new VfsEngine()
  await mountDefaultEphemeral(engine)
  const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), {
    formatIfEmpty: true,
    autoGc: false,
  })
  const mounted = await engine.mount({ at: "/disk", driver, createMountPoint: true })
  const descriptor = await engine.openPath("/disk", { access: "read", directory: true })
  const original = await engineStatfs(engine, "/disk")
  await engine.unmount(mounted.id, { detach: true })
  const replacement = await engine.mount({ at: "/disk", driver: new TmpfsDriver() })
  expect((await engineStatfs(engine, "/disk")).fsid).not.toBe(original.fsid)
  expect(await statfsOpenFile(engine, descriptor)).toEqual(original)
  await descriptor.close()
  await driver.whenReleased()
  expect(() => statfsOpenFile(engine, descriptor)).toThrow(
    expect.objectContaining({ errno: Errno.ESTALE }),
  )
  await engine.unmount(replacement.id)
})

/** Mount only the required operations so a new optional hook cannot silently enter this case. */
function requiredDriver(inner: TmpfsDriver): FilesystemDriver {
  return {
    kind: inner.kind,
    volumeId: inner.volumeId,
    devId: inner.devId,
    rootInode: inner.rootInode,
    readOnlyDriver: inner.readOnlyDriver,
    lookup: inner.lookup.bind(inner),
    getattr: inner.getattr.bind(inner),
    readlink: inner.readlink.bind(inner),
    readPages: inner.readPages.bind(inner),
    readRange: inner.readRange.bind(inner),
    readDirectory: inner.readDirectory.bind(inner),
    apply: inner.apply.bind(inner),
    sync: inner.sync.bind(inner),
    captureRevision: inner.captureRevision.bind(inner),
    releaseRevision: inner.releaseRevision.bind(inner),
    retainOpen: inner.retainOpen.bind(inner),
    releaseOpen: inner.releaseOpen.bind(inner),
    getDirectoryParent: inner.getDirectoryParent.bind(inner),
    getParentLinks: inner.getParentLinks.bind(inner),
    release: inner.release.bind(inner),
  }
}

test("a filesystem without the statfs hook answers ENOSYS", async () => {
  const engine = new VfsEngine()
  const driver = requiredDriver(new TmpfsDriver({ budget: engine.tmpfsBudget }))
  await engine.mount({ at: "/", driver })
  const directory = await engine.openPath("/", { access: "read", directory: true })
  try {
    await rejectsWith(engineStatfs(engine, "/"), Errno.ENOSYS)
    await rejectsWith(statfsOpenFile(engine, directory), Errno.ENOSYS)
  } finally {
    await directory.close()
    await driver.release()
  }
})

test.skipIf(process.platform !== "linux")(
  "a host mount reports the host filesystem's own statfs",
  async () => {
    const scratch = makeHostScratch()
    try {
      writeFileSync(join(scratch.path, "file.txt"), "x")
      const host = await mountHost(scratch.path)
      try {
        const status = await engineStatfs(host.engine, inHost("file.txt"))
        const native = statfsSync(scratch.path, { bigint: true })
        expect(status.usage.type).toBe(native.type)
        expect(status.usage.blockSize).toBe(Number(native.bsize))
        expect(status.usage.blocks).toBe(native.blocks)
        expect(status.fsid).toBe(host.driver.devId)
      } finally {
        await host.close()
      }
    } finally {
      scratch.remove()
    }
  },
)

// --- Guest imports -------------------------------------------------------------------------------

/** Registers the probe steps fill, by name. */
const R = {
  pipeRead: 1,
  pipeWrite: 2,
  socket: 3,
  socketPeer: 4,
  master: 5,
  slave: 6,
  ctty: 7,
  eventfd: 8,
  devNull: 9,
  file: 10,
  uptime: 11,
  meminfo: 12,
  loadavg: 13,
  srcFile: 14,
  roFile: 15,
  uptimeAfter: 16,
} as const satisfies Record<string, Reg>

function statfsOf(records: Map<string, ProbeRecord>, label: string): StatfsRecord {
  return decodeStatfs(probeOk(records, label))
}

const fdLink = (reg: Reg) => ["proc/self/fd/", { reg }] as const

function terminalSteps(): LabelledStep[] {
  return [
    ["pipe", { op: "pipe", read: R.pipeRead, write: R.pipeWrite }],
    ["socketpair", { op: "socketpair", a: R.socket, b: R.socketPeer }],
    ["setsid", { op: "setsid" }],
    ["openpt", { op: "openpt", out: R.master }],
    ["openPeer", { op: "openPeer", master: R.master, out: R.slave }],
    ["slave.link", { op: "readlink", path: fdLink(R.slave) }],
    ["openCtty", { op: "open", path: "dev/tty", out: R.ctty, rights: FILE_RIGHTS }],
    ["eventfd", { op: "eventfd", out: R.eventfd }],
    ["openNull", { op: "open", path: "dev/null", out: R.devNull, rights: FILE_RIGHTS }],
    [
      "openFile",
      { op: "open", path: "tmp/statfs.txt", out: R.file, rights: FILE_RIGHTS, oflags: O_CREAT },
    ],
  ]
}

function statfsSteps(): LabelledStep[] {
  const paths: LabelledStep[] = [
    ".",
    "tmp",
    "dev",
    "dev/shm",
    "dev/pts",
    "dev/pts/0",
    "dev/pts/ptmx",
    "dev/tty",
  ].map((path) => [`statfs ${path}`, { op: "statfs", path }])
  const descriptors: LabelledStep[] = Object.entries({
    pipeRead: R.pipeRead,
    socket: R.socket,
    master: R.master,
    slave: R.slave,
    ctty: R.ctty,
    eventfd: R.eventfd,
    devNull: R.devNull,
    file: R.file,
  }).map(([name, fd]) => [`fstatfs ${name}`, { op: "fstatfs", fd }])
  const extra: LabelledStep[] = [
    ["statfs proc", { op: "statfs", path: "proc" }],
    ["statfs slave link", { op: "statfs", path: fdLink(R.slave) }],
    ["statfs missing", { op: "statfs", path: "tmp/missing" }],
    ["statfs short", { op: "statfs", path: "tmp", bufLen: STATFS_RECORD_BYTES - 1 }],
    ["fstatfs short", { op: "fstatfs", fd: R.file, bufLen: STATFS_RECORD_BYTES + 1 }],
  ]
  return terminalSteps().concat(paths, descriptors, extra)
}

test("statfs and fstatfs report each mount's type, and a terminal reports the path it came from", async () => {
  const records = await runFdLinksProbe(statfsSteps())
  const type = (label: string) => statfsOf(records, label).type

  const root = statfsOf(records, "statfs .")
  expect(root.type).toBe(Number(FsMagic.TMPFS))
  expect(root.bsize).toBe(BLOCK_SIZE)
  expect(root.blocks).toBe(BigInt(MEMORY_ROOT_BYTES / BLOCK_SIZE))
  expect(root.namelen).toBe(NAME_MAX)
  expect(root.flags).toBe(StatfsFlag.VALID)
  expect(type("statfs tmp")).toBe(Number(FsMagic.TMPFS))
  expect(type("statfs dev/shm")).toBe(Number(FsMagic.TMPFS))
  expect(type("statfs proc")).toBe(Number(FsMagic.PROC))

  const dev = statfsOf(records, "statfs dev")
  expect(dev.type).toBe(Number(FsMagic.TMPFS))
  expect(dev.flags).toBe(StatfsFlag.VALID | StatfsFlag.RDONLY)
  expect(type("statfs dev/pts")).toBe(Number(FsMagic.DEVPTS))
  expect(type("statfs dev/pts/ptmx")).toBe(Number(FsMagic.DEVPTS))

  // A slave is on devpts, exactly as its /dev/pts name, also through its descriptor name.
  expect(decoder.decode(probeOk(records, "slave.link"))).toBe("/dev/pts/0")
  const slavePath = probeOk(records, "statfs dev/pts/0")
  expect(decodeStatfs(slavePath).type).toBe(Number(FsMagic.DEVPTS))
  expect(probeOk(records, "fstatfs slave")).toEqual(slavePath)
  expect(probeOk(records, "statfs slave link")).toEqual(slavePath)
  // A master and the controlling terminal are on /dev, as /dev/ptmx and /dev/tty are.
  expect(probeOk(records, "fstatfs master")).toEqual(probeOk(records, "statfs dev"))
  expect(probeOk(records, "fstatfs ctty")).toEqual(probeOk(records, "statfs dev/tty"))
  expect(probeOk(records, "fstatfs devNull")).toEqual(probeOk(records, "statfs dev"))

  // Descriptors with no inode are on Linux's pseudo filesystems.
  expect(type("fstatfs pipeRead")).toBe(Number(FsMagic.PIPEFS))
  expect(type("fstatfs socket")).toBe(Number(FsMagic.SOCKFS))
  expect(type("fstatfs eventfd")).toBe(Number(FsMagic.ANON_INODE_FS))
  expect(statfsOf(records, "fstatfs pipeRead").flags).toBe(StatfsFlag.VALID)

  // A file's descriptor is on the filesystem its path is.
  const file = statfsOf(records, "fstatfs file")
  const tmp = statfsOf(records, "statfs tmp")
  expect([file.type, file.fsid, file.blocks]).toEqual([tmp.type, tmp.fsid, tmp.blocks])

  expect(probeErrno(records, "statfs missing")).toBe(ENOENT)
  expect(probeErrno(records, "statfs short")).toBe(EINVAL)
  expect(probeErrno(records, "fstatfs short")).toBe(EINVAL)
})

test("statfs on a read-only bind mount reports ST_RDONLY, and the source mount does not", async () => {
  const records = await runFdLinksProbe(
    [
      ["statfs src", { op: "statfs", path: "src/note" }],
      ["statfs ro", { op: "statfs", path: "ro/note" }],
      ["open ro", { op: "open", path: "ro/note", out: R.roFile, rights: READ_RIGHTS }],
      ["fstatfs ro", { op: "fstatfs", fd: R.roFile }],
      ["open src", { op: "open", path: "src/note", out: R.srcFile, rights: READ_RIGHTS }],
      ["fstatfs src", { op: "fstatfs", fd: R.srcFile }],
    ],
    async (runtime) => {
      await runtime.filesystem.writeFile("/src/note", "hello")
      await runtime.filesystem.mkdirp("/ro")
      const source = await runtime.filesystem.root("/src")
      try {
        await runtime.mounts.bind(source, "/ro", { readOnly: true })
      } finally {
        await source.close()
      }
    },
  )
  const src = statfsOf(records, "statfs src")
  const ro = statfsOf(records, "statfs ro")
  expect(src.flags & StatfsFlag.RDONLY).toBe(0)
  expect(ro.flags & StatfsFlag.RDONLY).toBe(StatfsFlag.RDONLY)
  // One filesystem under two mounts: the same type and identity, the mount's own flags.
  expect([ro.type, ro.fsid]).toEqual([src.type, src.fsid])
  expect(probeOk(records, "fstatfs ro")).toEqual(probeOk(records, "statfs ro"))
  expect(probeOk(records, "fstatfs src")).toEqual(probeOk(records, "statfs src"))
})

/** The values of `/proc/meminfo` lines, in bytes, by label. */
function meminfoBytes(text: string): Map<string, number> {
  const lines = text.split("\n").filter((line) => line.includes(":"))
  return new Map(
    lines.map((line) => {
      const [label, rest] = line.split(":")
      return [label!, Number.parseInt(rest!, 10) * KIB]
    }),
  )
}

function procText(records: Map<string, ProbeRecord>, label: string): string {
  return decoder.decode(probeOk(records, label))
}

test("sysinfo agrees with /proc/uptime, /proc/loadavg and /proc/meminfo", async () => {
  const read = (name: string, path: string, out: Reg): LabelledStep[] => [
    [`open ${name}`, { op: "open", path, out, rights: RIGHT_FD_READ }],
    [name, { op: "read", fd: out }],
  ]
  const records = await runFdLinksProbe(
    read("uptime.before", "proc/uptime", R.uptime).concat(
      [["sysinfo", { op: "sysinfo" }]],
      read("uptime.after", "proc/uptime", R.uptimeAfter),
      read("meminfo", "proc/meminfo", R.meminfo),
      read("loadavg", "proc/loadavg", R.loadavg),
      [["sysinfo short", { op: "sysinfo", bufLen: SYSINFO_RECORD_BYTES - 1 }]],
    ),
  )
  const info = decodeSysinfo(probeOk(records, "sysinfo"))
  const seconds = (label: string) => Number.parseFloat(procText(records, label).split(" ")[0]!)
  // sysinfo rounds a partial second up; /proc/uptime shows hundredths.
  expect(info.uptime).toBeGreaterThanOrEqual(Math.floor(seconds("uptime.before")))
  expect(info.uptime).toBeLessThanOrEqual(Math.floor(seconds("uptime.after")) + 1)

  // Memory is whole pages of MemTotal and MemFree, in mem_unit units that fit 32 bits.
  const meminfo = meminfoBytes(procText(records, "meminfo"))
  const pages = (bytes: number) => Math.floor(bytes / PAGE_BYTES) * PAGE_BYTES
  expect(info.totalram * info.memUnit).toBe(pages(meminfo.get("MemTotal")!))
  expect(info.freeram * info.memUnit).toBe(pages(meminfo.get("MemFree")!))
  const fitsInBytes = pages(meminfo.get("MemTotal")!) < 2 ** 32
  expect(info.memUnit).toBe(fitsInBytes ? 1 : PAGE_BYTES)

  // Loads in sixteen fraction bits, tasks as /proc/loadavg's running/total counts them.
  const fields = procText(records, "loadavg").trim().split(" ")
  for (const [index, load] of info.loads.entries()) {
    expect(Math.abs(load / SYSINFO_LOAD_ONE - Number.parseFloat(fields[index]!))).toBeLessThan(
      0.011,
    )
  }
  expect(info.procs).toBe(Number.parseInt(fields[3]!.split("/")[1]!, 10) & U16_MASK)

  expect(probeErrno(records, "sysinfo short")).toBe(EINVAL)
})

test("a runtime-made file answers ENOSYS by descriptor, by path and by descriptor name", async () => {
  const records = await runFdLinksProbe([
    ["open hosts", { op: "open", path: "etc/hosts", out: R.file, rights: READ_RIGHTS }],
    ["fstatfs hosts", { op: "fstatfs", fd: R.file }],
    ["statfs hosts", { op: "statfs", path: "etc/hosts" }],
    ["statfs hosts nofollow", { op: "statfs", path: "etc/hosts", nofollow: true }],
    ["statfs hosts link", { op: "statfs", path: fdLink(R.file) }],
  ])
  expect(probeErrno(records, "fstatfs hosts")).toBe(ENOSYS)
  expect(probeErrno(records, "statfs hosts")).toBe(ENOSYS)
  expect(probeErrno(records, "statfs hosts nofollow")).toBe(ENOSYS)
  expect(probeErrno(records, "statfs hosts link")).toBe(ENOSYS)
})

test("statfs reports a path walk's errors and refuses unknown flags", async () => {
  const records = await runFdLinksProbe([
    [
      "open plain",
      { op: "open", path: "tmp/plain", out: R.file, rights: FILE_RIGHTS, oflags: O_CREAT },
    ],
    ["symlink loop", { op: "symlink", target: "loop", link: "tmp/loop" }],
    ["statfs under file", { op: "statfs", path: "tmp/plain/name" }],
    ["statfs loop", { op: "statfs", path: "tmp/loop" }],
    ["statfs loop nofollow", { op: "statfs", path: "tmp/loop", nofollow: true }],
    ["statfs tmp", { op: "statfs", path: "tmp" }],
    ["statfs flag 2", { op: "statfs", path: "tmp", flags: 2 }],
    ["statfs flag 31", { op: "statfs", path: "tmp", flags: 0x8000_0001 }],
  ])
  expect(probeErrno(records, "statfs under file")).toBe(ENOTDIR)
  expect(probeErrno(records, "statfs loop")).toBe(ELOOP)
  // Without following, the loop is a symbolic link on /tmp like any other name there.
  expect(probeOk(records, "statfs loop nofollow")).toEqual(probeOk(records, "statfs tmp"))
  expect(probeErrno(records, "statfs flag 2")).toBe(EINVAL)
  expect(probeErrno(records, "statfs flag 31")).toBe(EINVAL)
})

test("a record that would not fit the guest's memory is refused with EFAULT and writes nothing", async () => {
  const tail = 40
  const atTail = PROBE_MEMORY_BYTES - tail
  // Above 2 GiB, where a signed i32 address reaches JavaScript as a negative number.
  const high = 0x8000_0010
  const records = await runFdLinksProbe([
    [
      "open plain",
      { op: "open", path: "tmp/plain", out: R.file, rights: FILE_RIGHTS, oflags: O_CREAT },
    ],
    ["statfs tail", { op: "statfs", path: "tmp", buf: atTail }],
    ["fstatfs tail", { op: "fstatfs", fd: R.file, buf: atTail }],
    ["sysinfo tail", { op: "sysinfo", buf: atTail }],
    ["statfs high", { op: "statfs", path: "tmp", buf: high }],
    ["fstatfs high", { op: "fstatfs", fd: R.file, buf: high }],
    ["sysinfo high", { op: "sysinfo", buf: high }],
    ["tail", { op: "peek", at: atTail, length: tail }],
  ])
  for (const label of ["statfs", "fstatfs", "sysinfo"]) {
    expect(probeErrno(records, `${label} tail`)).toBe(EFAULT)
    expect(probeErrno(records, `${label} high`)).toBe(EFAULT)
  }
  expect(probeOk(records, "tail")).toEqual(new Uint8Array(tail))
})

test("a named FIFO is on the filesystem that holds its name, not pipefs", async () => {
  const records = await runFdLinksProbe([
    ["mkfifo", { op: "mkfifo", path: "tmp/fifo" }],
    ["statfs fifo", { op: "statfs", path: "tmp/fifo" }],
    // Opening a FIFO for reading and writing does not wait for a peer, as on Linux.
    ["open fifo", { op: "open", path: "tmp/fifo", out: R.pipeRead, rights: FILE_RIGHTS }],
    ["fstatfs fifo", { op: "fstatfs", fd: R.pipeRead }],
    ["statfs tmp", { op: "statfs", path: "tmp" }],
  ])
  expect(probeErrno(records, "mkfifo")).toBe(0)
  expect(statfsOf(records, "fstatfs fifo").type).toBe(Number(FsMagic.TMPFS))
  expect(probeOk(records, "fstatfs fifo")).toEqual(probeOk(records, "statfs tmp"))
  expect(probeOk(records, "statfs fifo")).toEqual(probeOk(records, "statfs tmp"))
})

test("fstatfs checks the descriptor and its stat right", async () => {
  const records = await runFdLinksProbe([
    ["open", { op: "open", path: "tmp", out: R.file, rights: RIGHT_FD_READ }],
    ["denied", { op: "fstatfs", fd: R.file }],
    ["close", { op: "close", fd: R.file }],
    ["closed", { op: "fstatfs", fd: R.file }],
  ])
  expect(probeErrno(records, "open")).toBe(0)
  expect(probeErrno(records, "denied")).toBe(ENOTCAPABLE)
  expect(probeErrno(records, "close")).toBe(0)
  expect(probeErrno(records, "closed")).toBe(EBADF)
})

test("a path-only descriptor reports the filesystem of the inode it names", async () => {
  const records = await runFdLinksProbe([
    ["setsid", { op: "setsid" }],
    ["openpt", { op: "openpt", out: R.master }],
    ["openPeer", { op: "openPeer", master: R.master, out: R.slave }],
    ["symlink", { op: "symlink", target: "/dev/pts/0", link: "tmp/pts-link" }],
    ["openPath tmp", { op: "openPath", path: "tmp", out: R.file }],
    ["openPath pts", { op: "openPath", path: "dev/pts/0", out: R.devNull }],
    ["openPath link", { op: "openPath", path: "tmp/pts-link", out: R.ctty, nofollow: true }],
    // A path-only descriptor serves no data: reading it fails EBADF, as on Linux.
    ["read pts", { op: "read", fd: R.devNull }],
    ["fstatfs tmp", { op: "fstatfs", fd: R.file }],
    ["fstatfs pts", { op: "fstatfs", fd: R.devNull }],
    ["fstatfs link", { op: "fstatfs", fd: R.ctty }],
    ["statfs tmp", { op: "statfs", path: "tmp" }],
    ["statfs pts", { op: "statfs", path: "dev/pts/0" }],
  ])
  expect(probeErrno(records, "read pts")).toBe(EBADF)
  expect(probeOk(records, "fstatfs tmp")).toEqual(probeOk(records, "statfs tmp"))
  expect(statfsOf(records, "fstatfs pts").type).toBe(Number(FsMagic.DEVPTS))
  expect(probeOk(records, "fstatfs pts")).toEqual(probeOk(records, "statfs pts"))
  // The link itself lives on /tmp, not on the devpts node it points at.
  expect(probeOk(records, "fstatfs link")).toEqual(probeOk(records, "statfs tmp"))
})

// --- Kernel requests -----------------------------------------------------------------------------

async function lazyStatfsReplies(paths: readonly (readonly [string, number])[]) {
  const fs = new SharedFilesystem({ storage: "memory" })
  const identity = fs.createIdentity()
  const materialized: string[] = []
  try {
    await fs.ready()
    const lazy = paths.map(([path]) => path)
    fs.registerLazyPaths({ prefixes: lazy }, async (path) => {
      materialized.push(path)
      await fs.mkdirp(path.slice(0, path.lastIndexOf("/")))
      await fs.writeFile(path, "lazy")
    })
    await fs.stat("/")
    const runtimeClient = new VfsRuntimeClient(fs.connect(identity))
    const ask = (path: string, flags: number) =>
      runtimeClient.client.invokeAsync(
        VfsOpcode.STATFS_AT,
        flags,
        -1n,
        0n,
        0n,
        encodeBytePath(path),
      )
    const root = await ask("/", StatFlagBit.FOLLOW | StatFlagBit.ROOTED)
    const replies = []
    // One lane carries one request at a time.
    for (const [path, flags] of paths) replies.push(await ask(path, flags))
    runtimeClient.close()
    return { root, replies, materialized }
  } finally {
    await fs.revoke(identity)
    fs.reap(identity)
    await fs.dispose()
  }
}

test("STATFS_AT materializes a lazy path, followed or not, before it answers", async () => {
  const follow = StatFlagBit.FOLLOW | StatFlagBit.ROOTED
  const { root, replies, materialized } = await lazyStatfsReplies([
    ["/lazy/followed.txt", follow],
    ["/lazy/unfollowed.txt", StatFlagBit.ROOTED],
  ])
  expect(root.errno).toBe(0)
  for (const reply of replies) {
    expect(reply.errno).toBe(0)
    // The same filesystem as /, whose free counts the materialized files have used.
    const { type, fsid } = decodeStatfs(root.payload)
    expect(decodeStatfs(reply.payload)).toMatchObject({ type, fsid })
  }
  expect(materialized.toSorted()).toEqual(["/lazy/followed.txt", "/lazy/unfollowed.txt"])
})

test("a statfs wait passes the path wait control on, and an unwinding wait is never an errno", () => {
  const controls: (SyncWaitControl | undefined)[] = []
  let failure: Error = new ExecutionUnwind("fatal signal")
  class FailingStatfsClient extends VfsGuestClient {
    override invokeSync(...args: Parameters<VfsGuestClient["invokeSync"]>): TerminalReply {
      if (args[0] !== VfsOpcode.STATFS_AT) return super.invokeSync(...args)
      controls.push(args[6])
      throw failure
    }
  }
  const fs = new TestVfs({ guestClient: FailingStatfsClient })
  try {
    const root = fs.preopen("/")
    // A path walk may park on a lazily provided path, so it carries the guest's wait control.
    const guestWaits: SyncWaitControl = { interruptPending: () => false }
    fs.supervisePathWaits(guestWaits)
    expect(() => fs.statfsAt(root, "tmp", true, true, true)).toThrow(ExecutionUnwind)
    expect(() => fs.statfs(root)).toThrow(ExecutionUnwind)
    expect(controls[0]).toBe(guestWaits)
    // Any other failure of the call is an errno the guest sees.
    failure = new Error("lane closed")
    expect(fs.statfsAt(root, "tmp", true, true, true)).toBe(EIO)
  } finally {
    fs.close()
  }
})
