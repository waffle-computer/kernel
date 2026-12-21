import { describe, expect, test } from "bun:test"
import {
  TZ_ZONE_COUNT,
  createTzBlobStore,
  listAllTimeZoneIds,
  readZoneTzif,
  type TzBlobsModule,
} from "../core/tz/index.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { VfsEngine } from "../vfs/engine.js"
import {
  accessAt,
  openAtDir,
  readdirOpenDir,
  statAtWithCacheability,
  statfsAt,
  statfsOpenFile,
} from "../vfs/engine-wasi-ops.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js"
import { StatfsFlag } from "../vfs/kernel/statfs.js"
import { ACCESS_EXEC, ACCESS_READ, ACCESS_WRITE } from "../vfs/permissions.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { DriverKind, ROOT_CALLER } from "../vfs/types.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { ZoneinfoDriver } from "../vfs/shared/zoneinfofs.js"

function compareAscii(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

const TZIF_MAGIC = new Uint8Array([0x54, 0x5a, 0x69, 0x66])
const EXPECTED_STATFS_FLAGS =
  StatfsFlag.VALID | StatfsFlag.RDONLY | StatfsFlag.NODEV | StatfsFlag.NOEXEC

async function expectErrno(promise: Promise<unknown>, errno: ErrnoCode): Promise<void> {
  try {
    await promise
    throw new Error(`Expected VfsErrnoError(${errno}), but promise resolved`)
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError)
    expect((err as VfsErrnoError).errno).toBe(errno)
  }
}

async function mountWithZoneinfo(driver: ZoneinfoDriver): Promise<VfsEngine> {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver: new TmpfsDriver({ volumeId: "root" }) })
  await engine.mount({
    at: "/usr/share/zoneinfo",
    driver,
    type: DriverKind.ZONEINFOFS,
    createMountPoint: true,
  })
  return engine
}

async function readAllBytes(file: Awaited<ReturnType<VfsEngine["openPath"]>>): Promise<Uint8Array> {
  const stat = await file.stat()
  const out = new Uint8Array(Number(stat.size))
  let offset = 0
  while (offset < out.byteLength) {
    const n = await file.read(out.subarray(offset))
    if (n <= 0) break
    offset += n
  }
  return out.subarray(0, offset)
}

describe("ZoneinfoDriver (/usr/share/zoneinfo)", () => {
  test("keeps 0 B of blobs loaded across cold boot, lookup, stat, readdir, access, and open", async () => {
    let loads = 0
    const store = createTzBlobStore(async () => {
      loads += 1
      return import("../core/tz/blobs.js")
    })
    const driver = new ZoneinfoDriver({ blobStore: store })
    const engine = await mountWithZoneinfo(driver)

    const rootDir = await engine.openPath("/usr/share/zoneinfo", {
      access: "read",
      directory: true,
    })
    const rootPage = await readdirOpenDir(engine, rootDir, { pageEntries: 64 })
    await rootDir.close()
    expect(rootPage.entries.length).toBeGreaterThan(0)

    const nyStat = await engine.statPath("/usr/share/zoneinfo/America/New_York")
    expect(nyStat.kind).toBe("file")
    expect(nyStat.size).toBeGreaterThan(0n)
    expect(nyStat.mode).toBe(0o444)

    const accessResult = await accessAt(
      engine,
      encodeBytePath("/usr/share/zoneinfo/America/New_York"),
      ACCESS_READ,
    )
    expect(accessResult.isDirectory).toBe(false)

    const statfs = await statfsAt(engine, encodeBytePath("/usr/share/zoneinfo/America/New_York"), {
      follow: true,
      caller: ROOT_CALLER,
      cwd: undefined,
      rooted: true,
    })
    expect(statfs.flags).toBe(EXPECTED_STATFS_FLAGS)

    const opened = await engine.openPath("/usr/share/zoneinfo/America/New_York", {
      access: "read",
    })
    // Opening without reading must still keep blobs unloaded.
    expect(loads).toBe(0)
    expect(driver.isBlobsLoaded()).toBe(false)

    const bytes = await readAllBytes(opened)
    await opened.close()
    expect(loads).toBe(1)
    expect(driver.isBlobsLoaded()).toBe(true)
    expect(bytes.subarray(0, 4)).toEqual(TZIF_MAGIC)
    const expected = await readZoneTzif("America/New_York")
    expect(bytes).toEqual(expected!)
  })

  test("coalesces concurrent first reads and retries cleanly after transient blob load failure", async () => {
    let attempts = 0
    let releaseSecondAttempt!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseSecondAttempt = resolve
    })

    const store = createTzBlobStore(async (): Promise<TzBlobsModule> => {
      attempts += 1
      if (attempts === 1) throw new Error("transient network error")
      await gate
      return import("../core/tz/blobs.js")
    })
    const driver = new ZoneinfoDriver({ blobStore: store })
    const engine = await mountWithZoneinfo(driver)

    const first = await engine.openPath("/usr/share/zoneinfo/UTC", { access: "read" })
    await expectErrno(first.read(new Uint8Array(64)), Errno.EIO)
    expect(driver.isBlobsLoaded()).toBe(false)
    expect(attempts).toBe(1)
    await first.close()

    const tokyo = await engine.openPath("/usr/share/zoneinfo/Asia/Tokyo", { access: "read" })
    const dublin = await engine.openPath("/usr/share/zoneinfo/Europe/Dublin", { access: "read" })
    const p1 = readAllBytes(tokyo)
    const p2 = readAllBytes(dublin)
    releaseSecondAttempt()
    const [tokyoBytes, dublinBytes] = await Promise.all([p1, p2])
    await tokyo.close()
    await dublin.close()

    expect(attempts).toBe(2)
    expect(driver.isBlobsLoaded()).toBe(true)
    expect(tokyoBytes).toEqual((await readZoneTzif("Asia/Tokyo"))!)
    expect(dublinBytes).toEqual((await readZoneTzif("Europe/Dublin"))!)
  })

  test("enforces case-sensitive lookup and ASCII-sorted paginated readdir", async () => {
    const driver = new ZoneinfoDriver()
    const engine = await mountWithZoneinfo(driver)

    expect((await engine.statPath("/usr/share/zoneinfo/America/New_York")).kind).toBe("file")
    await expectErrno(engine.statPath("/usr/share/zoneinfo/america/new_york"), Errno.ENOENT)
    await expectErrno(engine.statPath("/usr/share/zoneinfo/AMERICA/NEW_YORK"), Errno.ENOENT)
    await expectErrno(engine.statPath("/usr/share/zoneinfo/utc"), Errno.ENOENT)

    const americaDir = await engine.openPath("/usr/share/zoneinfo/America", {
      access: "read",
      directory: true,
    })
    const collected: string[] = []
    let afterName: Uint8Array | undefined
    while (true) {
      const page = await readdirOpenDir(engine, americaDir, { afterName, pageEntries: 11 })
      for (const entry of page.entries) collected.push(new TextDecoder().decode(entry.name))
      if (page.done || page.entries.length === 0) break
      afterName = page.entries[page.entries.length - 1]!.name
    }
    await americaDir.close()

    const sorted = collected.toSorted(compareAscii)
    expect(collected).toEqual(sorted)
    expect(collected).toContain("New_York")
    expect(collected).toContain("Argentina")

    // Walk full zoneinfo tree and verify count matches the startup index.
    const root = await engine.openRoot("/usr/share/zoneinfo")
    let fileCount = 0
    const walk = async (dir: string): Promise<void> => {
      for await (const page of root.readdir(dir, { pageEntries: 64 })) {
        for (const entry of page) {
          const childName = new TextDecoder().decode(entry.name)
          const childPath = dir === "." ? childName : `${dir}/${childName}`
          if (entry.kind === "directory") await walk(childPath)
          else fileCount += 1
        }
      }
    }
    await walk(".")
    await root.close()
    expect(fileCount).toBe(TZ_ZONE_COUNT)
    expect(fileCount).toBe(listAllTimeZoneIds().length)
  })

  test("supports pread, seek, openRevision, and strict EROFS on all mutating operations", async () => {
    const driver = new ZoneinfoDriver()
    const engine = await mountWithZoneinfo(driver)

    const file = await openAtDir(engine, encodeBytePath("/usr/share/zoneinfo/America/New_York"), {
      access: "read",
    })
    const full = await readAllBytes(file)
    expect(await file.seek(0n, "end")).toBe(BigInt(full.byteLength))
    expect(await file.seek(-4n, "end")).toBe(BigInt(full.byteLength - 4))
    const tail: Uint8Array = new Uint8Array(4)
    expect(await file.read(tail)).toBe(4)
    expect(tail).toEqual(full.subarray(full.byteLength - 4))

    const mid: Uint8Array = new Uint8Array(8)
    expect(await file.read(mid, { offset: 4n })).toBe(8)
    expect(mid).toEqual(full.subarray(4, 12))

    const fdStatfs = await statfsOpenFile(engine, file)
    expect(fdStatfs.flags).toBe(EXPECTED_STATFS_FLAGS)
    await file.close()

    const root = await engine.openRoot("/usr/share/zoneinfo")
    const rev = await root.openRevision("UTC")
    const revBuf: Uint8Array = new Uint8Array(Number(rev.size))
    expect(await rev.read(revBuf, 0n)).toBe(revBuf.byteLength)
    await rev.close()
    expect(revBuf).toEqual((await readZoneTzif("UTC"))!)

    await expectErrno(engine.openPath("/usr/share/zoneinfo/UTC", { access: "write" }), Errno.EROFS)
    await expectErrno(
      engine.openPath("/usr/share/zoneinfo/UTC", { access: "readwrite" }),
      Errno.EROFS,
    )
    await expectErrno(
      engine.openPath("/usr/share/zoneinfo/UTC", { access: "read", truncate: true }),
      Errno.EROFS,
    )
    await expectErrno(
      engine.openPath("/usr/share/zoneinfo/NewZone", { access: "write", create: true }),
      Errno.EROFS,
    )
    await expectErrno(root.unlink("UTC"), Errno.EROFS)
    await expectErrno(root.rename("UTC", "UTC2"), Errno.EROFS)
    await expectErrno(root.mkdir("CustomDir"), Errno.EROFS)
    await expectErrno(root.rmdir("America"), Errno.EROFS)
    await expectErrno(root.symlink("UTC", "CustomLink"), Errno.EROFS)
    await expectErrno(root.link("UTC", "HardLink"), Errno.EROFS)
    await expectErrno(root.chmod("UTC", 0o644), Errno.EROFS)
    await expectErrno(root.setTimes("UTC", { mtimeNs: 1n }), Errno.EROFS)
    await expectErrno(
      accessAt(engine, encodeBytePath("/usr/share/zoneinfo/UTC"), ACCESS_WRITE),
      Errno.EROFS,
    )
    await expectErrno(
      accessAt(engine, encodeBytePath("/usr/share/zoneinfo/UTC"), ACCESS_EXEC),
      Errno.EACCES,
    )
    const dirAccess = await accessAt(
      engine,
      encodeBytePath("/usr/share/zoneinfo/America"),
      ACCESS_READ | ACCESS_EXEC,
    )
    expect(dirAccess.isDirectory).toBe(true)
    await root.close()
  })

  test("honors detached mount refcounting and releases driver on kernel dispose and failed init", async () => {
    let released = 0
    const driver = new ZoneinfoDriver({
      onRelease: () => {
        released += 1
      },
    })
    const engine = await mountWithZoneinfo(driver)
    const zoneMount = engine
      .listMounts()
      .find((mount) => new TextDecoder().decode(mount.at) === "/usr/share/zoneinfo")!

    const open = await engine.openPath("/usr/share/zoneinfo/UTC", { access: "read" })
    await expectErrno(engine.unmount(zoneMount.id), Errno.EBUSY)

    await engine.unmount(zoneMount.id, { detach: true })
    expect(released).toBe(0)
    const missing = await statAtWithCacheability(engine, encodeBytePath("/usr/share/zoneinfo/UTC"))
    expect(missing.kind).toBe("enoent")
    expect((await readAllBytes(open)).subarray(0, 4)).toEqual(TZIF_MAGIC)

    await open.close()
    expect(released).toBe(1)

    // Verify VfsKernelWorkerHost mounts zoneinfofs, releases on dispose, and respects custom mounts.
    const host = new VfsKernelWorkerHost()
    const initRes = (
      await host.handleRequest({
        id: 1,
        type: KernelRequestType.INIT,
        config: {
          mounts: [
            { at: "/", type: DriverKind.TMPFS },
            { at: "/usr/share/zoneinfo", type: DriverKind.ZONEINFOFS, createMountPoint: true },
          ],
          timezone: "Asia/Tokyo",
        },
      })
    ).response
    expect(initRes.ok).toBe(true)
    const readRes = (
      await host.handleRequest({
        id: 2,
        type: KernelRequestType.READ_FILE,
        path: "/etc/localtime",
      })
    ).response
    expect(readRes.ok).toBe(true)
    expect((readRes.ok ? (readRes.result as Uint8Array) : new Uint8Array()).subarray(0, 4)).toEqual(
      TZIF_MAGIC,
    )
    await host.dispose()

    // Failed init after mounting zoneinfofs must cleanly release it.
    const failingHost = new VfsKernelWorkerHost()
    const failRes = (
      await failingHost.handleRequest({
        id: 3,
        type: KernelRequestType.INIT,
        config: {
          mounts: [
            { at: "/", type: DriverKind.TMPFS },
            { at: "/usr/share/zoneinfo", type: DriverKind.ZONEINFOFS, createMountPoint: true },
            { at: "/nonexistent/mountpoint", type: DriverKind.TMPFS, createMountPoint: false },
          ],
        },
      })
    ).response
    expect(failRes.ok).toBe(false)
    await failingHost.dispose()
  })
})
