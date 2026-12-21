import { describe, expect, test } from "bun:test"
import { readZoneTzif } from "../core/tz/index.js"
import { exportWorkspaceArchive } from "../vfs/archive/export.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { VfsEngine } from "../vfs/engine.js"
import {
  accessOpenFile,
  openAtDir,
  readdirOpenDir,
  readlinkAt,
  readlinkOpenFile,
  realpathAt,
  reopenOpenFile,
  statAtWithCacheability,
  statfsAt,
  statfsOpenFile,
  truncateOpenFile,
} from "../vfs/engine-wasi-ops.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js"
import { OfdResourceKind, ProcessFdTable, type CanonicalOfd } from "../vfs/kernel/ofd.js"
import { openInStagedNamespace, type StagedOpenContext } from "../vfs/kernel/staged-open.js"
import { PublicRootedHandle } from "../vfs/public/handles.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import {
  DEFAULT_GUEST_GID,
  DEFAULT_GUEST_UID,
  DriverKind,
  ROOT_CALLER,
  type CallerContext,
  type EntryVersion,
  type WatchBatch,
} from "../vfs/types.js"
import { VIRTUAL_ETC_DIR_INO, VIRTUAL_LOCALTIME_INO } from "../vfs/shared/virtual-localtime.js"
import { renamePath, symlinkPath, unlinkPath, writeWholeFile } from "../vfs/worker/host-file-io.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { readlinkPath, resolvePath } from "../vfs/worker/path-metadata.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { ZoneinfoDriver } from "../vfs/shared/zoneinfofs.js"

const decoder = new TextDecoder()
const encoder = new TextEncoder()

const GUEST_CALLER: CallerContext = {
  contextKey: 2,
  uid: 1000,
  gid: 1000,
  umask: 0o022,
}

async function expectErrno(
  promise: Promise<unknown>,
  errno: ErrnoCode,
  messagePattern?: RegExp,
): Promise<void> {
  try {
    await promise
    throw new Error(`Expected VfsErrnoError(${errno}), but promise resolved`)
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError)
    const vfsErr = err as VfsErrnoError
    expect(vfsErr.errno).toBe(errno)
    if (messagePattern) expect(vfsErr.message).toMatch(messagePattern)
  }
}

async function createEngine(
  timezone = "Asia/Tokyo",
  options: { readonly mountZoneinfo?: boolean } = {},
): Promise<{ readonly engine: VfsEngine; readonly rootDriver: TmpfsDriver }> {
  const engine = new VfsEngine({ timezone })
  const rootDriver = new TmpfsDriver({
    volumeId: `root-${timezone}`,
    uid: DEFAULT_GUEST_UID,
    gid: DEFAULT_GUEST_GID,
  })
  await engine.mount({ at: "/", driver: rootDriver })
  if (options.mountZoneinfo !== false) {
    await engine.mount({
      at: "/usr/share/zoneinfo",
      driver: new ZoneinfoDriver(),
      type: DriverKind.ZONEINFOFS,
      createMountPoint: true,
    })
  }
  return { engine, rootDriver }
}

async function listDirNames(engine: VfsEngine, path: string): Promise<string[]> {
  const dir = await engine.openPath(path, { access: "read", directory: true })
  const names: string[] = []
  try {
    const page = await readdirOpenDir(engine, dir, { pageEntries: 128 })
    for (const entry of page.entries) names.push(decoder.decode(entry.name))
  } finally {
    await dir.close()
  }
  return names
}

async function writeFileAsRoot(engine: VfsEngine, path: string, bytes: Uint8Array): Promise<void> {
  const file = await engine.openPath(
    path,
    { access: "write", create: true, truncate: true, mode: 0o644 },
    ROOT_CALLER,
  )
  try {
    await file.write(bytes)
  } finally {
    await file.close()
  }
}

async function readOpenFile(file: Awaited<ReturnType<VfsEngine["openPath"]>>): Promise<Uint8Array> {
  const st = await file.stat()
  const out = new Uint8Array(Number(st.size))
  let off = 0
  while (off < out.byteLength) {
    const n = await file.read(out.subarray(off))
    if (n <= 0) break
    off += n
  }
  return out.subarray(0, off)
}

function makeStagedContext(
  engine: VfsEngine,
  caller: CallerContext = ROOT_CALLER,
  cwd?: { readonly mountId: string; readonly dirIno: bigint },
): StagedOpenContext {
  return {
    engine,
    caller,
    cwd,
    fds: new ProcessFdTable(undefined, { lockOwnerPid: 1 }),
    guestFds: new Map(),
    virtualOfds: new Map(),
    hasMachineId: false,
    pinRegistry: undefined,
    onLastFdClosed: undefined,
    onLastRef: undefined,
  }
}

async function readAllArchiveBytes(driver: TmpfsDriver): Promise<Uint8Array> {
  const stream = exportWorkspaceArchive({ driver, sourceUuid: "test-vol", commit: 1n })
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const merged = new Uint8Array(total)
  let pos = 0
  for (const chunk of chunks) {
    merged.set(chunk, pos)
    pos += chunk.byteLength
  }
  return merged
}

function startWatchCollector(root: PublicRootedHandle) {
  const controller = new AbortController()
  const batches: WatchBatch[] = []
  const done = (async () => {
    for await (const batch of root.watch({ recursive: true, signal: controller.signal })) {
      batches.push(batch)
    }
  })()
  return {
    batches,
    changeCount(): number {
      return batches.filter((b) => b.kind === "changes").length
    },
    async flush(): Promise<void> {
      await Promise.resolve()
      await Promise.resolve()
    },
    async stop(): Promise<void> {
      controller.abort()
      await done
    },
  }
}

async function createDiskEngine(timezone = "Asia/Tokyo"): Promise<{
  readonly engine: VfsEngine
  readonly diskDriver: DiskfsDriver
  dispose(): Promise<void>
}> {
  const engine = new VfsEngine({ timezone })
  const diskDriver = await DiskfsDriver.open(new FaultingMemoryDisk(), { formatIfEmpty: true })
  const mounted = await engine.mount({ at: "/", driver: diskDriver })
  await engine.mount({
    at: "/usr/share/zoneinfo",
    driver: new ZoneinfoDriver(),
    type: DriverKind.ZONEINFOFS,
    createMountPoint: true,
  })
  return {
    engine,
    diskDriver,
    async dispose(): Promise<void> {
      await engine.retireZoneinfoMounts()
      await engine.unmount(mounted.id, { detach: true })
    },
  }
}

const BOGUS_ENTRY_VERSION: EntryVersion = {
  file: "wrong",
  content: "wrong",
  metadata: "wrong",
  entry: "wrong",
}

const PENDING_FILE_OPTIONS = {
  mode: 0o644,
  size: 4n,
  sha256: "a".repeat(64),
} as const

const RECEIPT_CONFLICT_PATTERN = /RECEIPT_CONFLICT/

interface LookupGate {
  arm(targetName: string): {
    readonly entered: Promise<void>
    release(): void
  }
}

function installLookupGate(driver: TmpfsDriver): LookupGate {
  const origLookup = driver.lookup.bind(driver)
  let pending:
    | {
        readonly targetName: string
        readonly entered: PromiseWithResolvers<void>
        readonly release: PromiseWithResolvers<void>
      }
    | undefined
  driver.lookup = async (caller, parentIno, name) => {
    const result = await origLookup(caller, parentIno, name)
    if (pending && decoder.decode(name) === pending.targetName) {
      const active = pending
      pending = undefined
      active.entered.resolve()
      await active.release.promise
    }
    return result
  }
  return {
    arm(targetName: string) {
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      pending = { targetName, entered, release }
      return {
        entered: entered.promise,
        release: () => release.resolve(),
      }
    },
  }
}

async function verifyCreatePendingOnDriver(
  engine: VfsEngine,
  driver: TmpfsDriver | DiskfsDriver,
): Promise<void> {
  // Bare root with an unrelated directory allocated at VIRTUAL_ETC_DIR_INO:
  // createPending("etc/localtime") must fail ENOENT without creating /other/localtime.
  ;(driver as unknown as { nextIno: bigint }).nextIno = VIRTUAL_ETC_DIR_INO
  const inner = await engine.openRoot("/")
  const publicRoot = new PublicRootedHandle(Symbol("pub"), engine, inner, driver, new Map())
  await inner.mkdir("other")
  expect((await engine.statPath("/other", { follow: false })).ino).toBe(VIRTUAL_ETC_DIR_INO)

  const bareCollector = startWatchCollector(publicRoot)
  try {
    await expectErrno(publicRoot.createPending("etc/localtime", PENDING_FILE_OPTIONS), Errno.ENOENT)
    await bareCollector.flush()
    await expectErrno(engine.statPath("/other/localtime", { follow: false }), Errno.ENOENT)
    await expectErrno(engine.statPath("/etc", { follow: false }), Errno.ENOENT)
    expect(bareCollector.batches).toEqual([])
  } finally {
    await bareCollector.stop()
  }

  // Physical empty /etc: createPending("etc/localtime") must fail EEXIST with 0 watch events.
  await inner.mkdir("etc")
  const etcCollector = startWatchCollector(publicRoot)
  try {
    await expectErrno(publicRoot.createPending("etc/localtime", PENDING_FILE_OPTIONS), Errno.EEXIST)
    await etcCollector.flush()
    expect(await listDirNames(engine, "/etc")).toEqual([])
    expect(await readlinkPath(engine, "/etc/localtime")).toBe("/usr/share/zoneinfo/Asia/Tokyo")
    expect(etcCollector.batches).toEqual([])

    // Positive control: creating a valid pending file succeeds and emits a watch change.
    await publicRoot.createPending("etc/real-pending", PENDING_FILE_OPTIONS)
    await etcCollector.flush()
    expect(etcCollector.changeCount()).toBe(1)
  } finally {
    await etcCollector.stop()
    await publicRoot.close()
  }
}

async function finishStagedBytes(
  root: PublicRootedHandle,
  payload: Uint8Array,
): Promise<Awaited<ReturnType<PublicRootedHandle["stageFile"]>>> {
  const stage = await root.stageFile()
  await stage.write(payload)
  await stage.finish()
  return stage
}

type DiskConflictVariant =
  | {
      readonly ifVersion: EntryVersion
      readonly ifSize?: bigint
      readonly ifSingleLink?: boolean
    }
  | {
      readonly ifVersion?: undefined
      readonly ifSize?: bigint
      readonly ifSingleLink?: boolean
    }

async function assertDiskBytesReceiptConflicts(
  retryRoot: PublicRootedHandle,
  operation: string,
  payload: Uint8Array,
  variants: readonly DiskConflictVariant[],
): Promise<void> {
  for (const variant of variants) {
    await expectErrno(
      retryRoot.replaceFile("etc/localtime", payload, {
        operation,
        ...variant,
        durability: "durable",
      }),
      Errno.EINVAL,
      RECEIPT_CONFLICT_PATTERN,
    )
  }
}

async function assertDiskStageReceiptConflicts(
  retryRoot: PublicRootedHandle,
  operation: string,
  payload: Uint8Array,
  variants: readonly DiskConflictVariant[],
): Promise<void> {
  for (const variant of variants) {
    const stage = await finishStagedBytes(retryRoot, payload)
    await expectErrno(
      retryRoot.replaceFile("etc/localtime", stage, {
        operation,
        ...variant,
        durability: "durable",
      }),
      Errno.EINVAL,
      RECEIPT_CONFLICT_PATTERN,
    )
    await stage.abort()
  }
}

describe("Virtual /etc/localtime unified VFS view", () => {
  test("preserves bare empty root while resolving /etc/localtime and rejects invalid paths", async () => {
    // Bare engine without even /usr/share/zoneinfo mounted keeps readdir("/") completely empty [].
    const { engine: bare } = await createEngine("Asia/Tokyo", { mountZoneinfo: false })
    expect(await listDirNames(bare, "/")).toEqual([])
    await expectErrno(bare.statPath("/etc"), Errno.ENOENT)
    await expectErrno(bare.statPath("/etc", { follow: false }), Errno.ENOENT)
    await expectErrno(bare.openPath("/etc", { access: "read" }), Errno.ENOENT)
    await expectErrno(bare.statPath("/etc/passwd"), Errno.ENOENT)
    await expectErrno(bare.statPath("/etc/../dev/null"), Errno.ENOENT)
    await expectErrno(bare.statPath("/etc/missing/../localtime"), Errno.ENOENT)

    const expectedTarget = "/usr/share/zoneinfo/Asia/Tokyo"
    const lstatBare = await bare.statPath("/etc/localtime", { follow: false })
    expect(lstatBare.kind).toBe("symlink")
    expect(lstatBare.mode).toBe(0o777)
    expect(lstatBare.ino).toBe(VIRTUAL_LOCALTIME_INO)
    expect(lstatBare.size).toBe(BigInt(expectedTarget.length))

    // Resolving /etc/localtime never materializes /etc!
    expect(await listDirNames(bare, "/")).toEqual([])
    await expectErrno(bare.statPath("/etc"), Errno.ENOENT)

    // Relative "etc/localtime" from "/" and "/etc/./localtime" resolve identically.
    const rootRef = await bare.retainDirectory(encodeBytePath("/"))
    try {
      const rel = await readlinkAt(bare, encodeBytePath("etc/localtime"), {
        cwd: rootRef,
        rooted: true,
      })
      expect(decoder.decode(rel.target)).toBe(expectedTarget)
      const dotted = await readlinkAt(bare, encodeBytePath("/etc/./localtime"), {
        cwd: rootRef,
        rooted: true,
      })
      expect(decoder.decode(dotted.target)).toBe(expectedTarget)
    } finally {
      await bare.releaseRetainedDirectory(rootRef)
    }

    // With zoneinfo mounted: follow, read, realpath, O_PATH|O_NOFOLLOW, and bare mutations.
    const { engine } = await createEngine("Asia/Tokyo")
    expect(await listDirNames(engine, "/")).toEqual(["usr"])
    await expectErrno(engine.statPath("/etc"), Errno.ENOENT)

    const opened = await engine.openPath("/etc/localtime", { access: "read" })
    expect(await readOpenFile(opened)).toEqual((await readZoneTzif("Asia/Tokyo"))!)
    await opened.close()

    expect(decoder.decode(await realpathAt(engine, encodeBytePath("/etc/localtime")))).toBe(
      expectedTarget,
    )
    expect(await readlinkPath(engine, "/etc/localtime")).toBe(expectedTarget)
    expect(await resolvePath(engine, "/etc/localtime")).toEqual({
      path: "/etc/localtime",
      kind: "symlink",
      target: expectedTarget,
    })

    // O_PATH | O_NOFOLLOW + fstat(fd) + readlinkat(fd, "") + fstatfs + reopen
    const pathFd = await openAtDir(engine, encodeBytePath("/etc/localtime"), {
      access: "path",
      noFollow: true,
    })
    const fdStat = await pathFd.stat()
    expect(fdStat.kind).toBe("symlink")
    expect(fdStat.ino).toBe(VIRTUAL_LOCALTIME_INO)
    expect(fdStat.mode).toBe(0o777)
    expect(fdStat.size).toBe(BigInt(expectedTarget.length))
    expect(decoder.decode((await readlinkOpenFile(engine, pathFd)).target)).toBe(expectedTarget)
    expect((await accessOpenFile(engine, pathFd, 0, ROOT_CALLER)).isDirectory).toBe(false)
    expect((await statfsOpenFile(engine, pathFd)).fsid).toBeGreaterThan(0n)
    await expectErrno(reopenOpenFile(engine, pathFd, { access: "read" }), Errno.ELOOP)
    const reopenedPath = await reopenOpenFile(engine, pathFd, { access: "path", noFollow: true })
    expect((await reopenedPath.stat()).ino).toBe(VIRTUAL_LOCALTIME_INO)
    await reopenedPath.close()
    await pathFd.close()

    // POSIX open/mutation semantics when physical /etc is absent
    await expectErrno(
      engine.openPath("/etc/localtime", { access: "read", noFollow: true }),
      Errno.ELOOP,
    )
    await expectErrno(engine.openPath("/etc/localtime", { access: "write" }), Errno.EROFS)
    await expectErrno(
      engine.openPath("/etc/localtime", { access: "read", truncate: true }),
      Errno.EROFS,
    )
    await expectErrno(
      engine.openPath("/etc/localtime", { access: "write", create: true, exclusive: true }),
      Errno.EEXIST,
    )
    await expectErrno(symlinkPath(engine, "/tmp/target", "/etc/localtime"), Errno.EEXIST)
    await expectErrno(unlinkPath(engine, "/etc/localtime"), Errno.EROFS)
    await expectErrno(renamePath(engine, "/etc/localtime", "/moved"), Errno.EROFS)

    // Atomic override via rename/replaceSymlink requires physical /etc to exist first (ENOENT).
    const root = await engine.openRoot("/")
    await writeWholeFile(engine, {
      id: 1,
      type: KernelRequestType.WRITE_FILE,
      path: "/prepared",
      bytes: encoder.encode("custom-tz"),
    })
    await expectErrno(root.rename("prepared", "etc/localtime"), Errno.ENOENT)
    await expectErrno(root.replaceSymlink("etc/localtime", "/usr/share/zoneinfo/UTC"), Errno.ENOENT)
    await expectErrno(root.symlink("/tmp/x", "etc/localtime"), Errno.EEXIST)
    await expectErrno(root.unlink("etc/localtime"), Errno.EROFS)
    await expectErrno(root.rename("etc/localtime", "moved"), Errno.EROFS)
    await root.close()

    // Still never materialized /etc!
    await expectErrno(engine.statPath("/etc"), Errno.ENOENT)
  })

  test("enforces physical /etc permissions, relative dirfd lookups, atomic overrides, and restore on unlink", async () => {
    const { engine, rootDriver } = await createEngine("America/New_York")
    const root = await engine.openRoot("/")
    await root.mkdir("etc", { mode: 0o755 })

    // readdir("/etc") and workspace archive stay strictly physical.
    expect(await listDirNames(engine, "/etc")).toEqual([])
    const archiveText = new TextDecoder("latin1").decode(await readAllArchiveBytes(rootDriver))
    expect(archiveText).not.toContain("localtime")

    // Relative lookups from open /etc directory handle work and enforce ACCESS_EXEC.
    const etcRef = await engine.retainDirectory(encodeBytePath("/etc"))
    try {
      const link = await readlinkAt(engine, encodeBytePath("localtime"), {
        cwd: etcRef,
        rooted: true,
        caller: GUEST_CALLER,
      })
      expect(decoder.decode(link.target)).toBe("/usr/share/zoneinfo/America/New_York")

      const st = await statAtWithCacheability(engine, encodeBytePath("localtime"), {
        cwd: etcRef,
        rooted: true,
        follow: false,
        caller: GUEST_CALLER,
      })
      expect(st.kind).toBe("stat")
      if (st.kind === "stat") {
        expect(st.stat.ino).toBe(VIRTUAL_LOCALTIME_INO)
        expect(st.cacheable).toBe(false)
      }

      const f = await openAtDir(
        engine,
        encodeBytePath("localtime"),
        { access: "read" },
        { cwd: etcRef, rooted: true, caller: GUEST_CALLER },
      )
      expect(await readOpenFile(f)).toEqual((await readZoneTzif("America/New_York"))!)
      await f.close()

      // Drop search permission on /etc: non-root must fail EACCES on both absolute and relative paths.
      await root.chmod("etc", 0o600)
      await expectErrno(
        openAtDir(
          engine,
          encodeBytePath("localtime"),
          { access: "read" },
          { cwd: etcRef, rooted: true, caller: GUEST_CALLER },
        ),
        Errno.EACCES,
      )
      await expectErrno(
        readlinkAt(engine, encodeBytePath("/etc/localtime"), {
          caller: GUEST_CALLER,
          rooted: true,
        }),
        Errno.EACCES,
      )
      await root.chmod("etc", 0o755)
    } finally {
      await engine.releaseRetainedDirectory(etcRef)
    }

    // Mutations against virtual /etc/localtime inside physical /etc
    await expectErrno(
      engine.openPath("/etc/localtime", { access: "write", create: true, exclusive: true }),
      Errno.EEXIST,
    )
    await expectErrno(root.symlink("/usr/share/zoneinfo/UTC", "etc/localtime"), Errno.EEXIST)
    await expectErrno(root.unlink("etc/localtime"), Errno.EROFS)
    await expectErrno(root.rename("etc/localtime", "etc/moved"), Errno.EROFS)

    await writeFileAsRoot(engine, "/etc/prepared", (await readZoneTzif("Europe/London"))!)
    await expectErrno(
      root.rename("etc/prepared", "etc/localtime", { noReplace: true }),
      Errno.EEXIST,
    )
    await expectErrno(root.rename("etc/prepared", "etc/localtime", { exchange: true }), Errno.EROFS)
    await expectErrno(
      root.replaceSymlink("etc/localtime", "/usr/share/zoneinfo/UTC", { exclusive: true }),
      Errno.EEXIST,
    )
    const bogusVersion: EntryVersion = {
      file: "wrong",
      content: "wrong",
      metadata: "wrong",
      entry: "wrong",
    }
    await expectErrno(
      root.replaceSymlink("etc/localtime", "/usr/share/zoneinfo/UTC", { ifVersion: bogusVersion }),
      Errno.ESTALE,
    )

    // Atomic rename(prepared, "/etc/localtime") overrides virtual fallback immediately.
    await root.rename("etc/prepared", "etc/localtime")
    const physStat = await engine.statPath("/etc/localtime", { follow: false })
    expect(physStat.kind).toBe("file")
    expect(physStat.ino).not.toBe(VIRTUAL_LOCALTIME_INO)
    expect(await listDirNames(engine, "/etc")).toEqual(["localtime"])
    const physFile = await engine.openPath("/etc/localtime", { access: "read" })
    expect(await readOpenFile(physFile)).toEqual((await readZoneTzif("Europe/London"))!)
    await physFile.close()

    // Unlinking physical override restores the virtual fallback immediately.
    expect(await root.unlink("etc/localtime")).toBe(true)
    expect(await listDirNames(engine, "/etc")).toEqual([])
    expect(decoder.decode(await engine.readlinkPath("/etc/localtime"))).toBe(
      "/usr/share/zoneinfo/America/New_York",
    )

    // Non-exclusive replaceSymlink also overrides atomically, and unlink restores fallback.
    await root.replaceSymlink("etc/localtime", "/usr/share/zoneinfo/UTC")
    expect(decoder.decode(await engine.readlinkPath("/etc/localtime"))).toBe(
      "/usr/share/zoneinfo/UTC",
    )
    expect((await engine.statPath("/etc/localtime", { follow: false })).ino).not.toBe(
      VIRTUAL_LOCALTIME_INO,
    )
    expect(await root.unlink("etc/localtime")).toBe(true)
    expect(decoder.decode(await engine.readlinkPath("/etc/localtime"))).toBe(
      "/usr/share/zoneinfo/America/New_York",
    )

    // Dangling physical symlink at /etc/localtime always wins (never silently falls back).
    await root.replaceSymlink("etc/localtime", "/does/not/exist")
    expect(decoder.decode(await engine.readlinkPath("/etc/localtime"))).toBe("/does/not/exist")
    await expectErrno(engine.statPath("/etc/localtime", { follow: true }), Errno.ENOENT)
    await expectErrno(engine.openPath("/etc/localtime", { access: "read" }), Errno.ENOENT)
    expect(await root.unlink("etc/localtime")).toBe(true)

    await root.close()
  })

  test("handles renamed /etc -> /etc.bak, non-directory /etc, dangling /etc symlink, and confinement", async () => {
    const { engine } = await createEngine("Asia/Tokyo")
    const root = await engine.openRoot("/")

    // Rename physical /etc -> /etc.bak: /etc.bak/localtime is strictly physical; /etc/localtime falls back.
    await root.mkdir("etc")
    await root.rename("etc", "etc.bak")
    await expectErrno(engine.statPath("/etc.bak/localtime", { follow: false }), Errno.ENOENT)
    await expectErrno(engine.readlinkPath("/etc.bak/localtime"), Errno.ENOENT)
    expect(decoder.decode(await engine.readlinkPath("/etc/localtime"))).toBe(
      "/usr/share/zoneinfo/Asia/Tokyo",
    )

    // Regular file at /etc -> ENOTDIR
    await writeWholeFile(engine, {
      id: 3,
      type: KernelRequestType.WRITE_FILE,
      path: "/etc",
      bytes: encoder.encode("not-a-dir"),
    })
    await expectErrno(engine.statPath("/etc/localtime", { follow: false }), Errno.ENOTDIR)
    await expectErrno(engine.openPath("/etc/localtime", { access: "read" }), Errno.ENOTDIR)
    await root.unlink("etc")

    // Dangling symlink at /etc -> ENOENT
    await root.symlink("/missing-etc-target", "etc")
    await expectErrno(engine.statPath("/etc/localtime", { follow: false }), Errno.ENOENT)
    await expectErrno(engine.openPath("/etc/localtime", { access: "read" }), Errno.ENOENT)
    await root.unlink("etc")

    // Confinement checks:
    // 1. Subdirectory root cannot escape to /etc/localtime or /usr/share/zoneinfo.
    await root.mkdir("sub")
    const subRoot = await engine.openRoot("/sub")
    await expectErrno(subRoot.stat("../etc/localtime", { follow: false }), Errno.ENOENT)
    await expectErrno(subRoot.stat("/etc/localtime", { follow: false }), Errno.ENOENT)
    await subRoot.close()

    // 2. Confined RootedFilesystem on `/` sees virtual symlink on lstat/readlink, but cannot cross into zoneinfofs.
    expect(decoder.decode(await root.readlink("etc/localtime"))).toBe(
      "/usr/share/zoneinfo/Asia/Tokyo",
    )
    await expectErrno(root.stat("etc/localtime", { follow: true }), Errno.EXDEV)

    // 3. Confined RootedFilesystem on `/etc` with absoluteSymlinks: "reject" refuses follow with EACCES.
    await root.mkdir("etc")
    const etcRoot = await engine.openRoot("/etc", { absoluteSymlinks: "reject" })
    expect(decoder.decode(await etcRoot.readlink("localtime"))).toBe(
      "/usr/share/zoneinfo/Asia/Tokyo",
    )
    await expectErrno(etcRoot.stat("localtime", { follow: true }), Errno.EACCES)
    await etcRoot.close()

    // 4. Confined WASI preopen (rooted: false) on `/etc` refuses following absolute symlink with EPERM.
    const etcRef = await engine.retainDirectory(encodeBytePath("/etc"))
    try {
      const l = await readlinkAt(engine, encodeBytePath("localtime"), {
        cwd: etcRef,
        rooted: false,
      })
      expect(decoder.decode(l.target)).toBe("/usr/share/zoneinfo/Asia/Tokyo")
      await expectErrno(
        openAtDir(
          engine,
          encodeBytePath("localtime"),
          { access: "read" },
          { cwd: etcRef, rooted: false },
        ),
        Errno.EPERM,
      )
    } finally {
      await engine.releaseRetainedDirectory(etcRef)
    }

    await root.close()
  })

  test("staged spawn opens resolve virtual /etc/localtime uniformly", async () => {
    const { engine } = await createEngine("Asia/Tokyo")
    const expected = (await readZoneTzif("Asia/Tokyo"))!

    const openStaged = async (
      path: string,
      options: Parameters<typeof openInStagedNamespace>[1]["options"],
      caller: CallerContext = ROOT_CALLER,
      cwd?: { readonly mountId: string; readonly dirIno: bigint },
    ): Promise<CanonicalOfd> => {
      const res = await openInStagedNamespace(
        makeStagedContext(engine, caller, cwd),
        {
          path,
          options,
          nonBlock: false,
          rights: 0xffff_ffffn,
          wasiRightsBase: 0xffff_ffffn,
          wasiRightsInheriting: 0xffff_ffffn,
        },
        false,
      )
      if ("fifo" in res) throw new Error("unexpected fifo")
      return res.ofd
    }

    // Bare root (no physical /etc)
    for (const candidate of ["/etc/localtime", "/etc/./localtime", "etc/localtime"]) {
      const ofd = await openStaged(candidate, { access: "read" })
      expect(ofd.resource.kind).toBe(OfdResourceKind.VFS)
      if (ofd.resource.kind === OfdResourceKind.VFS) {
        expect(await readOpenFile(ofd.resource.file)).toEqual(expected)
        await ofd.resource.file.close()
      }
    }
    await expectErrno(openStaged("/etc/missing/../localtime", { access: "read" }), Errno.ENOENT)
    await expectErrno(openStaged("/etc/localtime", { access: "write" }), Errno.EROFS)
    await expectErrno(openStaged("/etc/localtime", { access: "read", truncate: true }), Errno.EROFS)
    await expectErrno(
      openStaged("/etc/localtime", { access: "write", create: true, exclusive: true }),
      Errno.EEXIST,
    )
    await expectErrno(openStaged("/etc/localtime", { access: "read", noFollow: true }), Errno.ELOOP)

    // Physical /etc with relative cwd open + ACCESS_EXEC enforcement
    const root = await engine.openRoot("/")
    await root.mkdir("etc", { mode: 0o755 })
    const etcRef = await engine.retainDirectory(encodeBytePath("/etc"))
    try {
      const relOfd = await openStaged("localtime", { access: "read" }, GUEST_CALLER, etcRef)
      if (relOfd.resource.kind === OfdResourceKind.VFS) {
        expect(await readOpenFile(relOfd.resource.file)).toEqual(expected)
        await relOfd.resource.file.close()
      }
      await root.chmod("etc", 0o600)
      await expectErrno(
        openStaged("localtime", { access: "read" }, GUEST_CALLER, etcRef),
        Errno.EACCES,
      )
      await root.chmod("etc", 0o755)
    } finally {
      await engine.releaseRetainedDirectory(etcRef)
    }

    // Physical override wins in staged open too
    const london = (await readZoneTzif("Europe/London"))!
    await writeFileAsRoot(engine, "/etc/prepared", london)
    await root.rename("etc/prepared", "etc/localtime")
    const physOfd = await openStaged("/etc/localtime", { access: "read" })
    if (physOfd.resource.kind === OfdResourceKind.VFS) {
      expect(await readOpenFile(physOfd.resource.file)).toEqual(london)
      await physOfd.resource.file.close()
    }
    await root.close()
  })

  test("isolates simultaneous runtimes with different timezones and validates explicit timezone synchronously", async () => {
    for (const invalid of ["", "Invalid/Zone", "america/new_york", "../etc/passwd", "+05:30"]) {
      expect(() => new VfsEngine({ timezone: invalid })).toThrow(RangeError)
    }

    const hostA = new VfsKernelWorkerHost()
    const hostB = new VfsKernelWorkerHost()
    try {
      const mounts = [
        { at: "/", type: DriverKind.TMPFS },
        { at: "/usr/share/zoneinfo", type: DriverKind.ZONEINFOFS, createMountPoint: true },
      ] as const
      const initA = (
        await hostA.handleRequest({
          id: 1,
          type: KernelRequestType.INIT,
          config: { mounts, timezone: "Asia/Tokyo" },
        })
      ).response
      const initB = (
        await hostB.handleRequest({
          id: 1,
          type: KernelRequestType.INIT,
          config: { mounts, timezone: "America/New_York" },
        })
      ).response
      expect(initA.ok).toBe(true)
      expect(initB.ok).toBe(true)

      const linkA = (
        await hostA.handleRequest({
          id: 2,
          type: KernelRequestType.READLINK,
          path: "/etc/localtime",
        })
      ).response
      const linkB = (
        await hostB.handleRequest({
          id: 2,
          type: KernelRequestType.READLINK,
          path: "/etc/localtime",
        })
      ).response
      expect(linkA).toMatchObject({ ok: true, result: "/usr/share/zoneinfo/Asia/Tokyo" })
      expect(linkB).toMatchObject({ ok: true, result: "/usr/share/zoneinfo/America/New_York" })

      const bytesA = (
        await hostA.handleRequest({
          id: 3,
          type: KernelRequestType.READ_FILE,
          path: "/etc/localtime",
        })
      ).response
      const bytesB = (
        await hostB.handleRequest({
          id: 3,
          type: KernelRequestType.READ_FILE,
          path: "/etc/localtime",
        })
      ).response
      expect(bytesA.ok && bytesB.ok).toBe(true)
      if (bytesA.ok && bytesB.ok) {
        expect(bytesA.result).toEqual((await readZoneTzif("Asia/Tokyo"))!)
        expect(bytesB.result).toEqual((await readZoneTzif("America/New_York"))!)
      }
    } finally {
      await hostA.dispose()
      await hostB.dispose()
    }
  })

  test("statfs on /etc/localtime works with and without following symlink", async () => {
    const { engine } = await createEngine("Asia/Tokyo")
    const followed = await statfsAt(engine, encodeBytePath("/etc/localtime"), {
      follow: true,
      caller: ROOT_CALLER,
      cwd: undefined,
      rooted: true,
    })
    const zoneStatfs = await statfsAt(engine, encodeBytePath("/usr/share/zoneinfo/Asia/Tokyo"), {
      follow: true,
      caller: ROOT_CALLER,
      cwd: undefined,
      rooted: true,
    })
    expect(followed).toEqual(zoneStatfs)

    const unfollowed = await statfsAt(engine, encodeBytePath("/etc/localtime"), {
      follow: false,
      caller: ROOT_CALLER,
      cwd: undefined,
      rooted: true,
    })
    const rootStatfs = await statfsAt(engine, encodeBytePath("/"), {
      follow: true,
      caller: ROOT_CALLER,
      cwd: undefined,
      rooted: true,
    })
    expect(unfollowed).toEqual(rootStatfs)
  })

  test("bounds lookups through a dangling /etc -> /tmp/localtime symlink and symlink loops", async () => {
    const { engine, rootDriver } = await createEngine("Asia/Tokyo")
    const root = await engine.openRoot("/")
    await root.mkdir("tmp")
    await root.symlink("/tmp/localtime", "etc")

    let lookupCount = 0
    const origLookup = rootDriver.lookup.bind(rootDriver)
    rootDriver.lookup = (...args) => {
      lookupCount += 1
      return origLookup(...args)
    }

    await expectErrno(engine.statPath("/etc/localtime", { follow: false }), Errno.ENOENT)
    await expectErrno(engine.statPath("/etc/localtime", { follow: true }), Errno.ENOENT)
    await expectErrno(engine.statPath("/tmp/localtime", { follow: false }), Errno.ENOENT)
    await expectErrno(engine.openPath("/etc/localtime", { access: "read" }), Errno.ENOENT)
    expect(lookupCount).toBeLessThan(64)

    // Symlink loop at /etc: /etc/localtime returns ELOOP and unrelated /tmp/localtime returns ENOENT in bounded steps.
    await root.unlink("etc")
    await root.symlink("/loop-a", "etc")
    await root.symlink("/etc", "loop-a")
    lookupCount = 0
    await expectErrno(engine.statPath("/etc/localtime", { follow: false }), Errno.ELOOP)
    await expectErrno(engine.statPath("/tmp/localtime", { follow: false }), Errno.ENOENT)
    expect(lookupCount).toBeLessThan(200)
    await root.close()
  })

  test("rejects ordinary host write on a separate /etc mount and through a symlink into it", async () => {
    const { engine } = await createEngine("Asia/Tokyo")
    const etcDriver = new TmpfsDriver({
      volumeId: "separate-etc",
      uid: DEFAULT_GUEST_UID,
      gid: DEFAULT_GUEST_GID,
    })
    await engine.mount({ at: "/etc", driver: etcDriver, createMountPoint: true })

    expect((await engine.statPath("/etc/localtime", { follow: false })).kind).toBe("symlink")
    expect(await readlinkPath(engine, "/etc/localtime")).toBe("/usr/share/zoneinfo/Asia/Tokyo")

    await expectErrno(
      writeWholeFile(engine, {
        id: 10,
        type: KernelRequestType.WRITE_FILE,
        path: "/etc/localtime",
        bytes: encoder.encode("should-not-write"),
      }),
      Errno.EROFS,
    )
    expect(await listDirNames(engine, "/etc")).toEqual([])
    expect(await readlinkPath(engine, "/etc/localtime")).toBe("/usr/share/zoneinfo/Asia/Tokyo")

    const root = await engine.openRoot("/")
    await root.symlink("/etc/localtime", "alias-localtime")
    await expectErrno(
      writeWholeFile(engine, {
        id: 11,
        type: KernelRequestType.WRITE_FILE,
        path: "/alias-localtime",
        bytes: encoder.encode("should-not-write-via-symlink"),
      }),
      Errno.EROFS,
    )
    expect(await listDirNames(engine, "/etc")).toEqual([])
    expect(await readlinkPath(engine, "/etc/localtime")).toBe("/usr/share/zoneinfo/Asia/Tokyo")
    await root.close()
  })

  test("enforces exclusive and version preconditions on PublicRootedHandle replaceFile and replaceContent", async () => {
    const { engine, rootDriver } = await createEngine("Asia/Tokyo")
    const inner = await engine.openRoot("/")
    const publicRoot = new PublicRootedHandle(Symbol("pub"), engine, inner, rootDriver, new Map())
    await inner.mkdir("etc")
    const collector = startWatchCollector(publicRoot)

    try {
      // Raw bytes exclusive replaceFile must fail EEXIST without publishing or emitting watch events.
      await expectErrno(
        publicRoot.replaceFile("etc/localtime", encoder.encode("raw-bytes"), {
          exclusive: true,
          operation: "op-raw-excl",
          durability: "visible",
        }),
        Errno.EEXIST,
      )
      await collector.flush()
      expect(await listDirNames(engine, "/etc")).toEqual([])
      expect(await readlinkPath(engine, "/etc/localtime")).toBe("/usr/share/zoneinfo/Asia/Tokyo")
      expect(collector.batches).toEqual([])

      // Finished FileStage exclusive replaceFile must fail EEXIST and leave the stage usable elsewhere.
      const stage = await publicRoot.stageFile()
      await stage.write(encoder.encode("staged-bytes"))
      await stage.finish()
      await expectErrno(
        publicRoot.replaceFile("etc/localtime", stage, {
          exclusive: true,
          operation: "op-stage-excl",
          durability: "visible",
        }),
        Errno.EEXIST,
      )
      await collector.flush()
      expect(await listDirNames(engine, "/etc")).toEqual([])
      expect(collector.batches).toEqual([])

      // Stale ifVersion and mismatched ifSize on finished stage must fail ESTALE and keep stage intact.
      await expectErrno(
        publicRoot.replaceFile("etc/localtime", stage, {
          ifVersion: BOGUS_ENTRY_VERSION,
          operation: "op-stage-stale",
          durability: "visible",
        }),
        Errno.ESTALE,
      )
      await expectErrno(
        publicRoot.replaceFile("etc/localtime", stage, {
          ifSize: 999n,
          operation: "op-stage-size",
          durability: "visible",
        }),
        Errno.ESTALE,
      )
      await collector.flush()
      expect(collector.batches).toEqual([])

      // Positive control: the failed stage still publishes cleanly elsewhere and emits a watch batch.
      await publicRoot.replaceFile("etc/other", stage, {
        exclusive: true,
        operation: "op-stage-other",
        durability: "visible",
      })
      await collector.flush()
      expect(decoder.decode((await inner.readFile("etc/other")).bytes)).toBe("staged-bytes")
      expect(collector.changeCount()).toBe(1)

      // No-follow replaceContent checks ifVersion/ifSize (ESTALE) before returning EISDIR on both bytes and stage.
      const rcStage = await publicRoot.stageFile()
      await rcStage.write(encoder.encode("content"))
      await rcStage.finish()
      await expectErrno(
        publicRoot.replaceContent("etc/localtime", encoder.encode("content"), {
          followFinalSymlink: false,
          ifVersion: BOGUS_ENTRY_VERSION,
          operation: "op-rc-bytes-stale",
          durability: "visible",
        }),
        Errno.ESTALE,
      )
      await expectErrno(
        publicRoot.replaceContent("etc/localtime", encoder.encode("content"), {
          followFinalSymlink: false,
          ifSize: 999n,
          operation: "op-rc-bytes-size",
          durability: "visible",
        }),
        Errno.ESTALE,
      )
      await expectErrno(
        publicRoot.replaceContent("etc/localtime", encoder.encode("content"), {
          followFinalSymlink: false,
          operation: "op-rc-bytes-nofollow",
          durability: "visible",
        }),
        Errno.EISDIR,
      )
      await expectErrno(
        publicRoot.replaceContent("etc/localtime", rcStage, {
          followFinalSymlink: false,
          ifVersion: BOGUS_ENTRY_VERSION,
          operation: "op-rc-stage-stale",
          durability: "visible",
        }),
        Errno.ESTALE,
      )
      await expectErrno(
        publicRoot.replaceContent("etc/localtime", rcStage, {
          followFinalSymlink: false,
          ifSize: 999n,
          operation: "op-rc-stage-size",
          durability: "visible",
        }),
        Errno.ESTALE,
      )
      await expectErrno(
        publicRoot.replaceContent("etc/localtime", rcStage, {
          followFinalSymlink: false,
          operation: "op-rc-stage-nofollow",
          durability: "visible",
        }),
        Errno.EISDIR,
      )
      await rcStage.abort()

      // Matching virtual ifVersion on non-exclusive replaceFile installs the physical override.
      const virtualStat = await inner.stat("etc/localtime", { follow: false })
      await publicRoot.replaceFile("etc/localtime", encoder.encode("custom-tz"), {
        ifVersion: virtualStat.version,
        operation: "op-replace-ifversion",
        durability: "visible",
      })
      expect(decoder.decode((await inner.readFile("etc/localtime")).bytes)).toBe("custom-tz")
    } finally {
      await collector.stop()
      await publicRoot.close()
    }
  })

  test("handles bare-root PublicRootedHandle replaceSymlink, recursive mkdir, and directory-onto-symlink rename", async () => {
    const { engine, rootDriver } = await createEngine("Asia/Tokyo")
    const inner = await engine.openRoot("/")
    const publicRoot = new PublicRootedHandle(Symbol("pub"), engine, inner, rootDriver, new Map())
    try {
      // Bare root: public replaceSymlink must fail ENOENT (not EROFS) without materializing /etc.
      await expectErrno(
        publicRoot.replaceSymlink("etc/localtime", "/usr/share/zoneinfo/UTC", {
          operation: "op-bare-sym",
          durability: "visible",
        }),
        Errno.ENOENT,
      )
      await expectErrno(engine.statPath("/etc"), Errno.ENOENT)

      // Bare root: recursive mkdir("etc/localtime") must fail EEXIST without materializing /etc.
      await expectErrno(inner.mkdir("etc/localtime", { recursive: true }), Errno.EEXIST)
      await expectErrno(engine.statPath("/etc"), Errno.ENOENT)

      // Physical empty /etc: recursive mkdir("etc/localtime") must fail EEXIST, preserving virtual symlink.
      await inner.mkdir("etc", { recursive: true })
      await expectErrno(inner.mkdir("etc/localtime", { recursive: true }), Errno.EEXIST)
      expect(await listDirNames(engine, "/etc")).toEqual([])
      expect(await readlinkPath(engine, "/etc/localtime")).toBe("/usr/share/zoneinfo/Asia/Tokyo")

      // Physical /etc/dir: renaming a directory onto virtual /etc/localtime must fail ENOTDIR.
      await inner.mkdir("etc/dir")
      await expectErrno(inner.rename("etc/dir", "etc/localtime"), Errno.ENOTDIR)
      expect((await engine.statPath("/etc/dir", { follow: false })).kind).toBe("directory")
      expect(await readlinkPath(engine, "/etc/localtime")).toBe("/usr/share/zoneinfo/Asia/Tokyo")
    } finally {
      await publicRoot.close()
    }
  })

  test("never confuses physical inodes colliding with virtual inode numbers for virtual /etc/localtime", async () => {
    const { engine, rootDriver } = await createEngine("Asia/Tokyo")
    // Force TmpfsDriver's allocator to issue exact VIRTUAL_ETC_DIR_INO and VIRTUAL_LOCALTIME_INO.
    ;(rootDriver as unknown as { nextIno: bigint }).nextIno = VIRTUAL_ETC_DIR_INO
    const root = await engine.openRoot("/")
    await root.mkdir("phys-dir")
    await root.symlink("/usr", "other")

    const physDirStat = await engine.statPath("/phys-dir", { follow: false })
    const otherStat = await engine.statPath("/other", { follow: false })
    expect(physDirStat.ino).toBe(VIRTUAL_ETC_DIR_INO)
    expect(otherStat.ino).toBe(VIRTUAL_LOCALTIME_INO)

    // Physical symlink at VIRTUAL_LOCALTIME_INO must return "/usr", never the virtual timezone target.
    expect(await readlinkPath(engine, "/other")).toBe("/usr")
    expect(decoder.decode(await root.readlink("other"))).toBe("/usr")
    expect(await resolvePath(engine, "/other")).toEqual({
      path: "/other",
      kind: "symlink",
      target: "/usr",
    })
    const otherPathFd = await openAtDir(engine, encodeBytePath("/other"), {
      access: "path",
      noFollow: true,
    })
    expect(decoder.decode((await readlinkOpenFile(engine, otherPathFd)).target)).toBe("/usr")
    expect(decoder.decode((await engine.openFilePath(otherPathFd))!)).toBe("/other")
    await otherPathFd.close()

    // Physical directory at VIRTUAL_ETC_DIR_INO must NOT synthesize a virtual localtime child.
    await expectErrno(engine.statPath("/phys-dir/localtime", { follow: false }), Errno.ENOENT)

    // Virtual /etc/localtime still works and physical /other can be unlinked normally.
    expect(await readlinkPath(engine, "/etc/localtime")).toBe("/usr/share/zoneinfo/Asia/Tokyo")
    expect(await root.unlink("other")).toBe(true)
    await root.close()
  })

  test("rejects O_DIRECTORY reopen and truncation on retained virtual O_PATH descriptors", async () => {
    const { engine } = await createEngine("Asia/Tokyo")
    const pathFd = await openAtDir(engine, encodeBytePath("/etc/localtime"), {
      access: "path",
      noFollow: true,
    })
    try {
      await expectErrno(
        reopenOpenFile(engine, pathFd, { access: "path", directory: true }),
        Errno.ENOTDIR,
      )
      await expectErrno(truncateOpenFile(engine, pathFd, 0n, false), Errno.EINVAL)
      await expectErrno(pathFd.truncate(0n), Errno.EBADF)
      await expectErrno(pathFd.read(new Uint8Array(4)), Errno.EBADF)
      await expectErrno(pathFd.write(new Uint8Array(4)), Errno.EBADF)
      await expectErrno(pathFd.seek(0n, "start"), Errno.EBADF)
      await expectErrno(readdirOpenDir(engine, pathFd), Errno.ENOTDIR)
    } finally {
      await pathFd.close()
    }
  })

  test("rejects stage or sealed tree aborted while destination lookup is suspended", async () => {
    const { engine, rootDriver } = await createEngine("Asia/Tokyo")
    const inner = await engine.openRoot("/")
    const publicRoot = new PublicRootedHandle(Symbol("pub"), engine, inner, rootDriver, new Map())
    await writeFileAsRoot(engine, "/existing.txt", encoder.encode("keep-me"))
    const lookupGate = installLookupGate(rootDriver)

    try {
      // 1. replaceFile(stage) aborted during resolvePublicPublishConditions lookup
      const stage1 = await finishStagedBytes(publicRoot, encoder.encode("new-data"))
      const gate1 = lookupGate.arm("existing.txt")
      const rfPending = publicRoot.replaceFile("existing.txt", stage1, {
        operation: "op-abort-rf",
        durability: "visible",
      })
      await gate1.entered
      await stage1.abort()
      gate1.release()
      await expectErrno(rfPending, Errno.EINVAL)
      expect(decoder.decode((await inner.readFile("existing.txt")).bytes)).toBe("keep-me")

      // 2. replaceContent(stage) with followFinalSymlink: false aborted during resolvePublicPublishConditions lookup
      const stage2 = await finishStagedBytes(publicRoot, encoder.encode("new-body"))
      const gate2 = lookupGate.arm("existing.txt")
      const rcPending = publicRoot.replaceContent("existing.txt", stage2, {
        followFinalSymlink: false,
        operation: "op-abort-rc",
        durability: "visible",
      })
      await gate2.entered
      await stage2.abort()
      gate2.release()
      await expectErrno(rcPending, Errno.EINVAL)
      expect(decoder.decode((await inner.readFile("existing.txt")).bytes)).toBe("keep-me")

      // 3. publishTree(sealedTree) released during resolvePublicPublishConditions lookup
      const treeStage = await publicRoot.stageTree()
      await treeStage.root.replaceFile("nested.txt", encoder.encode("tree-data"), {
        exclusive: true,
        operation: "op-tree-inner",
        durability: "visible",
      })
      const sealed = await treeStage.seal()
      const gate3 = lookupGate.arm("new-tree")
      const treePending = publicRoot.publishTree("new-tree", sealed, {
        exclusive: true,
        operation: "op-abort-tree",
        durability: "visible",
      })
      await gate3.entered
      await sealed.release()
      gate3.release()
      await expectErrno(treePending, Errno.EINVAL)
      await expectErrno(engine.statPath("/new-tree", { follow: false }), Errno.ENOENT)
      expect(decoder.decode((await inner.readFile("existing.txt")).bytes)).toBe("keep-me")
    } finally {
      await publicRoot.close()
    }
  })

  test("rejects createPending against virtual /etc/localtime and bare-root sentinel on tmpfs and diskfs", async () => {
    const tmp = await createEngine("Asia/Tokyo")
    await verifyCreatePendingOnDriver(tmp.engine, tmp.rootDriver)

    const disk = await createDiskEngine("Asia/Tokyo")
    try {
      await verifyCreatePendingOnDriver(disk.engine, disk.diskDriver)
    } finally {
      await disk.dispose()
    }
  })

  test("preserves Diskfs durable receipt bindings for exact retries and rejects conflicting retries of virtual overrides", async () => {
    const disk = await createDiskEngine("Asia/Tokyo")
    const { engine, diskDriver } = disk
    const inner = await engine.openRoot("/")
    const publicRoot = new PublicRootedHandle(Symbol("p1"), engine, inner, diskDriver, new Map())
    const retryInner = await engine.openRoot("/")
    const retryRoot = new PublicRootedHandle(
      Symbol("p2"),
      engine,
      retryInner,
      diskDriver,
      new Map(),
    )
    await inner.mkdir("etc")
    const virtualStat = await inner.stat("etc/localtime", { follow: false })
    const collector = startWatchCollector(publicRoot)

    try {
      // 1. Durable replaceFile (bytes) with matching virtual ifVersion + ifSize + ifSingleLink
      const bytesPayload = encoder.encode("disk-bytes-tz")
      const pubBytes1 = await publicRoot.replaceFile("etc/localtime", bytesPayload, {
        operation: "op-disk-bytes",
        ifVersion: virtualStat.version,
        ifSize: virtualStat.size,
        ifSingleLink: true,
        durability: "durable",
      })
      await collector.flush()
      const changesAfterBytes = collector.changeCount()
      expect(changesAfterBytes).toBeGreaterThan(0)
      expect(decoder.decode((await inner.readFile("etc/localtime")).bytes)).toBe("disk-bytes-tz")

      // Exact identical retry on a fresh handle replays idempotently with zero duplicate watch events.
      const pubBytes2 = await retryRoot.replaceFile("etc/localtime", bytesPayload, {
        operation: "op-disk-bytes",
        ifVersion: virtualStat.version,
        ifSize: virtualStat.size,
        ifSingleLink: true,
        durability: "durable",
      })
      await collector.flush()
      expect(pubBytes2.version).toEqual(pubBytes1.version)
      expect(collector.changeCount()).toBe(changesAfterBytes)

      // Conflicting retries varying ifVersion, ifSize (omitted/changed), or ifSingleLink (omitted/false) must fail RECEIPT_CONFLICT.
      const conditionalConflicts: readonly DiskConflictVariant[] = [
        { ifSize: virtualStat.size, ifSingleLink: true },
        { ifVersion: BOGUS_ENTRY_VERSION, ifSize: virtualStat.size, ifSingleLink: true },
        { ifVersion: virtualStat.version, ifSingleLink: true },
        { ifVersion: virtualStat.version, ifSize: virtualStat.size + 1n, ifSingleLink: true },
        { ifVersion: virtualStat.version, ifSize: virtualStat.size },
        { ifVersion: virtualStat.version, ifSize: virtualStat.size, ifSingleLink: false },
      ]
      await assertDiskBytesReceiptConflicts(
        retryRoot,
        "op-disk-bytes",
        bytesPayload,
        conditionalConflicts,
      )
      await inner.unlink("etc/localtime")

      // Omitted ifSingleLink vs explicit ifSingleLink: false must also produce distinct digests (bytes).
      await publicRoot.replaceFile("etc/localtime", bytesPayload, {
        operation: "op-disk-bytes-omitted-link",
        ifVersion: virtualStat.version,
        durability: "durable",
      })
      await assertDiskBytesReceiptConflicts(retryRoot, "op-disk-bytes-omitted-link", bytesPayload, [
        { ifVersion: virtualStat.version, ifSingleLink: false },
      ])
      await inner.unlink("etc/localtime")

      // 2. Durable replaceFile (finished stage) with matching virtual ifVersion + ifSize + ifSingleLink
      const stagePayload = encoder.encode("disk-stage-tz")
      const stage1 = await finishStagedBytes(publicRoot, stagePayload)
      const pubStage1 = await publicRoot.replaceFile("etc/localtime", stage1, {
        operation: "op-disk-stage",
        ifVersion: virtualStat.version,
        ifSize: virtualStat.size,
        ifSingleLink: true,
        durability: "durable",
      })
      await collector.flush()
      const changesAfterStage = collector.changeCount()

      const stage2 = await finishStagedBytes(retryRoot, stagePayload)
      const pubStage2 = await retryRoot.replaceFile("etc/localtime", stage2, {
        operation: "op-disk-stage",
        ifVersion: virtualStat.version,
        ifSize: virtualStat.size,
        ifSingleLink: true,
        durability: "durable",
      })
      await collector.flush()
      expect(pubStage2.version).toEqual(pubStage1.version)
      expect(collector.changeCount()).toBe(changesAfterStage)

      await assertDiskStageReceiptConflicts(
        retryRoot,
        "op-disk-stage",
        stagePayload,
        conditionalConflicts,
      )
      await inner.unlink("etc/localtime")

      // Omitted ifSingleLink vs explicit ifSingleLink: false must also produce distinct digests (stage).
      const stageOmitted = await finishStagedBytes(publicRoot, stagePayload)
      await publicRoot.replaceFile("etc/localtime", stageOmitted, {
        operation: "op-disk-stage-omitted-link",
        ifVersion: virtualStat.version,
        durability: "durable",
      })
      await assertDiskStageReceiptConflicts(retryRoot, "op-disk-stage-omitted-link", stagePayload, [
        { ifVersion: virtualStat.version, ifSingleLink: false },
      ])
      await inner.unlink("etc/localtime")

      // 3. Durable replaceSymlink with matching virtual ifVersion
      const pubSym1 = await publicRoot.replaceSymlink("etc/localtime", "/usr/share/zoneinfo/UTC", {
        operation: "op-disk-sym",
        ifVersion: virtualStat.version,
        durability: "durable",
      })
      await collector.flush()
      const changesAfterSym = collector.changeCount()

      const pubSym2 = await retryRoot.replaceSymlink("etc/localtime", "/usr/share/zoneinfo/UTC", {
        operation: "op-disk-sym",
        ifVersion: virtualStat.version,
        durability: "durable",
      })
      await collector.flush()
      expect(pubSym2.version).toEqual(pubSym1.version)
      expect(collector.changeCount()).toBe(changesAfterSym)

      await expectErrno(
        retryRoot.replaceSymlink("etc/localtime", "/usr/share/zoneinfo/UTC", {
          operation: "op-disk-sym",
          durability: "durable",
        }),
        Errno.EINVAL,
        RECEIPT_CONFLICT_PATTERN,
      )
      await expectErrno(
        retryRoot.replaceSymlink("etc/localtime", "/usr/share/zoneinfo/UTC", {
          operation: "op-disk-sym",
          ifVersion: BOGUS_ENTRY_VERSION,
          durability: "durable",
        }),
        Errno.EINVAL,
        RECEIPT_CONFLICT_PATTERN,
      )
    } finally {
      await collector.stop()
      await retryRoot.close()
      await publicRoot.close()
      await disk.dispose()
    }
  })

  test("closing a virtual /etc/localtime handle does not unlock an unrelated physical file at VIRTUAL_LOCALTIME_INO", async () => {
    const { engine, rootDriver } = await createEngine("Asia/Tokyo")
    ;(rootDriver as unknown as { nextIno: bigint }).nextIno = VIRTUAL_LOCALTIME_INO
    await writeFileAsRoot(engine, "/locked.txt", encoder.encode("locked"))
    expect((await engine.statPath("/locked.txt", { follow: false })).ino).toBe(
      VIRTUAL_LOCALTIME_INO,
    )

    const callerA: CallerContext = { contextKey: 10, uid: 0, gid: 0, umask: 0o022 }
    const callerB: CallerContext = { contextKey: 20, uid: 0, gid: 0, umask: 0o022 }
    const lockedA = await engine.openPath("/locked.txt", { access: "readwrite" }, callerA)
    const lockedB = await engine.openPath("/locked.txt", { access: "readwrite" }, callerB)
    try {
      await lockedA.lock({ style: "posix", type: "exclusive", whence: "set", start: 0n })
      expect(
        await lockedB.getLock({ style: "posix", type: "exclusive", whence: "set", start: 0n }),
      ).toBeDefined()

      // Open and close virtual /etc/localtime in the exact same caller context as the lock holder.
      const virtualFd = await openAtDir(
        engine,
        encodeBytePath("/etc/localtime"),
        { access: "path", noFollow: true },
        { caller: callerA, rooted: true },
      )
      await virtualFd.close()

      // Closing the virtual handle must NOT clear callerA's physical POSIX lock.
      expect(
        await lockedB.getLock({ style: "posix", type: "exclusive", whence: "set", start: 0n }),
      ).toBeDefined()

      await lockedA.close()
      expect(
        await lockedB.getLock({ style: "posix", type: "exclusive", whence: "set", start: 0n }),
      ).toBeUndefined()
    } finally {
      await lockedA.close()
      await lockedB.close()
    }
  })
})
