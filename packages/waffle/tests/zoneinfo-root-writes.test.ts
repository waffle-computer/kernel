import { afterEach, describe, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { readZoneTzif } from "../core/tz/index.js"
import type { RootedFilesystem } from "../index.js"
import { decodePathBytes, encodePathBytes } from "../core/path-bytes.js"
import { VfsEngine } from "../vfs/engine.js"
import { openAtDir, realpathAt, statAtWithCacheability } from "../vfs/engine-wasi-ops.js"
import type { RetainedDirRef } from "../vfs/engine-helpers.js"
import { Errno } from "../vfs/errno.js"
import { OfdResourceKind, ProcessFdTable } from "../vfs/kernel/ofd.js"
import { openInStagedNamespace } from "../vfs/kernel/staged-open.js"
import { ZoneinfoDriver } from "../vfs/shared/zoneinfofs.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { DEFAULT_GUEST_GID, DEFAULT_GUEST_UID, DriverKind, ROOT_CALLER } from "../vfs/types.js"
import { mkdirPath } from "../vfs/worker/host-file-io.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)

const TOKYO = "/usr/share/zoneinfo/Asia/Tokyo"
const SUPPORT_DIRECTORIES = ["dev", "proc", "run", "tmp"]

interface Running {
  readonly name: string
  readonly fs: SharedFilesystem
  readonly volume: RootedFilesystem
}

/** Start a runtime filesystem on the persistent workspace `name`. */
async function start(name = "zoneinfo-root-writes"): Promise<Running> {
  const fs = new SharedFilesystem({
    storage: "opfs",
    name,
    timezone: "Asia/Tokyo",
    opfsIo: testOpfsWorker,
    worker: () => new (kernelWorkerClass())() as unknown as Worker,
  })
  cleanup.push(() => fs.dispose())
  await fs.ready()
  return { name, fs, volume: await fs.root("/") }
}

async function restart(running: Running): Promise<Running> {
  await running.volume.close()
  await running.fs.sync()
  await running.fs.dispose()
  return start(running.name)
}

/** Start on a workspace whose contents no runtime has touched: `prepare` writes them first. */
async function startExisting(
  prepare: (volume: RootedFilesystem) => Promise<void>,
): Promise<Running> {
  const workspaces = createBrowserWorkspacesApi()
  const { id } = await workspaces.create({ name: "existing" })
  const session = await workspaces.open(id)
  await prepare(session.filesystem)
  await session.close()
  return start(id)
}

/** What the root volume itself holds: a rooted handle sees no other mount and nothing virtual. */
async function volumeNames(volume: RootedFilesystem, path: string): Promise<string[]> {
  const names: string[] = []
  for await (const page of volume.readdir(path))
    names.push(...page.map((entry) => decodePathBytes(entry.name)))
  return names.toSorted()
}

async function expectZones(fs: SharedFilesystem): Promise<void> {
  const tokyo = (await readZoneTzif("Asia/Tokyo"))!
  expect(await fs.readFile(TOKYO)).toEqual(tokyo)
  expect(await fs.readFile("/etc/localtime")).toEqual(tokyo)
  expect((await fs.stat("/usr/share/zoneinfo"))?.kind).toBe("dir")
}

describe("a persistent root volume", () => {
  test("gains no /usr across start, stop and reopen", async () => {
    withBrowserStorage()
    let running = await start()
    for (let run = 0; run < 2; run += 1) {
      expect(await volumeNames(running.volume, ".")).toEqual(SUPPORT_DIRECTORIES)
      await expectZones(running.fs)
      expect(await running.fs.stat("/usr")).toBeUndefined()
      expect(await volumeNames(running.volume, ".")).toEqual(SUPPORT_DIRECTORIES)
      running = await restart(running)
    }
  })

  test.each([
    ["usr", []],
    ["usr/share", ["share"]],
  ] as const)("keeps an existing %s directory as it was", async (directory, usrNames) => {
    withBrowserStorage()
    const running = await startExisting((volume) => volume.mkdir(directory, { recursive: true }))
    await expectZones(running.fs)
    expect(await volumeNames(running.volume, "usr")).toEqual([...usrNames])
    if (usrNames.length > 0) expect(await volumeNames(running.volume, "usr/share")).toEqual([])
    // Nothing is mounted beneath it, so it can be replaced while the runtime runs.
    await running.volume.rename("usr", "retired")
    await running.volume.symlink("retired", "usr")
    await expectZones(running.fs)
    await running.volume.unlink("usr")
    await running.volume.unlink("retired", { recursive: true })
    await expectZones(running.fs)
    expect(await volumeNames(running.volume, ".")).toEqual(SUPPORT_DIRECTORIES)
  })

  test("leaves the images behind a repointed /usr link alone and removable", async () => {
    withBrowserStorage()
    let running = await startExisting(async (volume) => {
      await volume.mkdir("images/one/usr/bin", { recursive: true })
      await volume.mkdir("images/two/usr/bin", { recursive: true })
      // Writable by the guest the kernel mounts as, so only the kernel's restraint protects it.
      for (const image of ["one", "two"]) await volume.chmod(`images/${image}/usr`, 0o777)
      await volume.symlink("images/one", "current")
      await volume.symlink("current/usr", "usr")
    })
    await expectZones(running.fs)
    expect(await volumeNames(running.volume, "images/one/usr")).toEqual(["bin"])

    await running.volume.symlink("images/two", "next")
    await running.volume.rename("next", "current")
    await expectZones(running.fs)
    await running.volume.rename("images/one", "images/retired")
    await running.volume.unlink("images/retired", { recursive: true })
    expect(await volumeNames(running.volume, "images")).toEqual(["two"])
    expect(await volumeNames(running.volume, "images/two/usr")).toEqual(["bin"])

    running = await restart(running)
    await expectZones(running.fs)
    expect(await volumeNames(running.volume, "images/two/usr")).toEqual(["bin"])
  })

  test("holds what a host writes at the zone path, parents included", async () => {
    withBrowserStorage()
    const { fs, volume } = await start()
    await expectZones(fs)
    await fs.writeFile("/usr/share/zoneinfo/UTC", "mine")
    expect(await volumeNames(volume, "usr/share/zoneinfo")).toEqual(["UTC"])
    expect(await fs.readText("/usr/share/zoneinfo/UTC")).toBe("mine")
  })

  test("gives physical zone data precedence and serves its own again once that is gone", async () => {
    withBrowserStorage()
    const { fs, volume } = await startExisting(async (existing) => {
      await existing.mkdir("usr/share/zoneinfo/Asia", { recursive: true })
      const bytes = new TextEncoder().encode("mine")
      const options = { operation: "zone", durability: "visible" } as const
      await existing.replaceFile(TOKYO.slice(1), bytes, options)
    })
    expect(await fs.readText(TOKYO)).toBe("mine")
    expect(await fs.readText("/etc/localtime")).toBe("mine")
    expect(await fs.readFile("/usr/share/zoneinfo/UTC")).toBeUndefined()
    await volume.unlink("usr/share/zoneinfo", { recursive: true })
    await expectZones(fs)
  })
})

test("a stored workspace opened on its own shows only what it holds", async () => {
  withBrowserStorage()
  const workspaces = createBrowserWorkspacesApi()
  const { id } = await workspaces.create({ name: "stored" })
  const { filesystem, close } = await workspaces.open(id)
  expect(await errnoOf(filesystem.stat(TOKYO.slice(1)))).toBe(Errno.ENOENT)
  await close()

  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ volumeId: "root" }) })
  expect(await errnoOf(engine.statPath(TOKYO))).toBe(Errno.ENOENT)
})

async function engineWithRoot(): Promise<VfsEngine> {
  const engine = new VfsEngine({ timezone: "Asia/Tokyo" })
  const driver = new TmpfsDriver({
    volumeId: "root",
    uid: DEFAULT_GUEST_UID,
    gid: DEFAULT_GUEST_GID,
  })
  await engine.mount({ at: "/", driver })
  engine.serveZoneinfo(() => new ZoneinfoDriver())
  return engine
}

const encode = encodePathBytes
const errnoOf = async (action: Promise<unknown>) =>
  ((await rejection(action)) as { errno?: number }).errno

/** Open `path` as a spawn's file action does. */
async function stagedKind(engine: VfsEngine, path: string, cwd?: RetainedDirRef): Promise<string> {
  const opened = await openInStagedNamespace(
    {
      engine,
      caller: ROOT_CALLER,
      cwd,
      fds: new ProcessFdTable(undefined, { lockOwnerPid: 1 }),
      guestFds: new Map(),
      virtualOfds: new Map(),
      hasMachineId: false,
      pinRegistry: undefined,
      onLastFdClosed: undefined,
      onLastRef: undefined,
    },
    {
      path,
      options: { access: "read" },
      nonBlock: false,
      rights: 0xffff_ffffn,
      wasiRightsBase: 0xffff_ffffn,
      wasiRightsInheriting: 0xffff_ffffn,
    },
    false,
  )
  if ("fifo" in opened) throw new Error("unexpected fifo")
  const { resource } = opened.ofd
  if (resource.kind !== OfdResourceKind.VFS) throw new Error("unexpected device")
  const { kind } = await resource.file.stat()
  await resource.file.close()
  return kind
}

describe("the served /usr/share/zoneinfo", () => {
  test("keeps its own path, and its parent is whatever /usr/share is", async () => {
    const engine = await engineWithRoot()
    const real = async (path: string) => decodePathBytes(await realpathAt(engine, encode(path)))
    expect(await real("/usr/./share/zoneinfo/")).toBe("/usr/share/zoneinfo")
    expect(await real("/etc/localtime")).toBe(TOKYO)
    expect(await real("/usr/share/zoneinfo/Asia/../UTC")).toBe("/usr/share/zoneinfo/UTC")

    const zones = await engine.retainDirectory(encode("/usr/share/zoneinfo"))
    expect(decodePathBytes(await engine.reconstructRetainedDirPath(zones))).toBe(
      "/usr/share/zoneinfo",
    )
    expect(await stagedKind(engine, "Asia/Tokyo", zones)).toBe("file")
    // No /usr/share: climbing out of the served directory finds nothing, never "/".
    expect(await errnoOf(engine.statPath("/usr/share/zoneinfo/.."))).toBe(Errno.ENOENT)
    expect(await errnoOf(stagedKind(engine, "../zoneinfo/UTC", zones))).toBe(Errno.ENOENT)

    const root = await engine.openRoot("/")
    await root.mkdir("usr/share/doc", { recursive: true })
    expect(await real("/usr/share/zoneinfo/../doc")).toBe("/usr/share/doc")
    expect(await stagedKind(engine, "../doc", zones)).toBe("directory")
    expect(await stagedKind(engine, "../zoneinfo/UTC", zones)).toBe("file")
    await engine.releaseRetainedDirectory(zones)
    await root.close()
  })

  test("resolves in spawn-time opens and from a directory descriptor", async () => {
    const engine = await engineWithRoot()
    expect(await stagedKind(engine, TOKYO)).toBe("file")
    expect(await stagedKind(engine, "/etc/localtime")).toBe("file")
    expect(await stagedKind(engine, "/usr/share/zoneinfo/")).toBe("directory")
    expect(await errnoOf(stagedKind(engine, "/usr/share/missing/UTC"))).toBe(Errno.ENOENT)

    const root = await engine.openRoot("/")
    await root.mkdir("usr/share", { recursive: true })
    const share = await engine.retainDirectory(encode("/usr/share"))
    expect(await stagedKind(engine, "zoneinfo/UTC", share)).toBe("file")
    // A guest confined to /usr/share reads zones but cannot climb out through them.
    const confined = { cwd: share, rooted: false }
    const zone = await openAtDir(engine, encode("zoneinfo/UTC"), { access: "read" }, confined)
    expect((await zone.stat()).kind).toBe("file")
    await zone.close()
    const escape = openAtDir(engine, encode("zoneinfo/../.."), { access: "read" }, confined)
    expect(await errnoOf(escape)).toBe(Errno.EPERM)
    await engine.releaseRetainedDirectory(share)
    await root.close()
  })

  test("only the canonical path serves it, and never from a stale cache", async () => {
    const engine = await engineWithRoot()
    const root = await engine.openRoot("/")
    await root.mkdir("opt/usr/share", { recursive: true })
    expect(await errnoOf(engine.statPath("/opt/usr/share/zoneinfo"))).toBe(Errno.ENOENT)
    expect(await errnoOf(engine.statPath("/share/zoneinfo"))).toBe(Errno.ENOENT)
    expect(await errnoOf(engine.statPath("/usr/share"))).toBe(Errno.ENOENT)
    expect(await statAtWithCacheability(engine, encode(TOKYO))).toMatchObject({
      kind: "stat",
      cacheable: false,
    })
    expect(engine.listMounts().map(({ type }) => type)).toEqual([DriverKind.TMPFS])
    await root.close()
  })

  test("directories and mounts made at its path are real", async () => {
    const engine = await engineWithRoot()
    const at = "/usr/share/zoneinfo"
    const mountAt = (createMountPoint: boolean) =>
      engine.mount({ at, driver: new TmpfsDriver({ volumeId: "zones" }), createMountPoint })
    expect(await errnoOf(engine.statPath(at, { attachedOnly: true }))).toBe(Errno.ENOENT)
    expect(await errnoOf(mountAt(false))).toBe(Errno.ENOENT)
    await mkdirPath(engine, at, true, 0o755)
    expect((await engine.statPath(at, { attachedOnly: true })).kind).toBe("directory")
    expect(await errnoOf(engine.statPath(TOKYO))).toBe(Errno.ENOENT)
    const mounted = await mountAt(false)
    await engine.unmount(mounted.id)
    const root = await engine.openRoot("/")
    await root.rmdir("usr/share/zoneinfo")
    expect((await engine.statPath(TOKYO)).kind).toBe("file")
    await root.close()
  })
})
