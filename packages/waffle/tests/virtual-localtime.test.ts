import { describe, expect, test } from "bun:test"
import { readZoneTzif } from "../core/tz/index.js"
import { exportWorkspaceArchive } from "../vfs/archive/export.js"
import { encodeBytePath } from "../vfs/bytes.js"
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
} from "../vfs/engine-wasi-ops.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js"
import { OfdResourceKind, ProcessFdTable, type CanonicalOfd } from "../vfs/kernel/ofd.js"
import { openInStagedNamespace, type StagedOpenContext } from "../vfs/kernel/staged-open.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import {
  DEFAULT_GUEST_GID,
  DEFAULT_GUEST_UID,
  DriverKind,
  ROOT_CALLER,
  type CallerContext,
  type EntryVersion,
} from "../vfs/types.js"
import { VIRTUAL_LOCALTIME_INO } from "../vfs/shared/virtual-localtime.js"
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

async function expectErrno(promise: Promise<unknown>, errno: ErrnoCode): Promise<void> {
  try {
    await promise
    throw new Error(`Expected VfsErrnoError(${errno}), but promise resolved`)
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError)
    expect((err as VfsErrnoError).errno).toBe(errno)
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
})
