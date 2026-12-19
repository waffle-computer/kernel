import { SUCCESS } from "../core/control/errno.js"
import { withRelayLanes, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import {
  RelayLaneOp,
  PIPE_WRITE_RIGHTS,
  PIPE_READ_RIGHTS,
  type OpenResult,
} from "./fixtures/relay-lane-ops.js"
import { VfsEngine, TmpfsDriver, ROOT_CALLER } from "../vfs/index.js"
import { PublicRootedHandle } from "../vfs/public/handles.js"
import { DiskfsDriver } from "../vfs/diskfs/engine.js"
import { withPendingContent } from "../vfs/transport/pending-wait.js"
import { RemoteObjectTable } from "../vfs/worker/remote-objects.js"
import { RemoteObjectClient } from "../vfs/worker/remote-client.js"
import { LazyPathEventType } from "../vfs/worker/protocol.js"
import {
  OpenFlagBit,
  ProbeStatus,
  ProbeFlagBit,
  StatFlagBit,
  VfsOpcode,
} from "../vfs/transport/lane-layout.js"
import { encodeProbePayload } from "../vfs/wasi/errno-map.js"
import { afterEach, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { memoryDisks } from "../testing/memory-disks.js"
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import type { RootedFilesystem } from "../vfs/public/types.js"
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import type { PendingIdentity } from "../vfs/types.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed()) await stop()
})
const bytes = new TextEncoder().encode("pending bytes ".repeat(600))
const path = "/mnt/tool"
const alias = "/mnt/alias"
const link = "/mnt/link"
const visible = { durability: "visible" } as const
const durable = { durability: "durable" } as const

function options(content = bytes, mode = 0o755) {
  return {
    mode,
    size: BigInt(content.length),
    sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex"),
  }
}

function neverSettles(): Promise<never> {
  return new Promise(() => {})
}

function guest(fs: SharedFilesystem) {
  const identity = fs.createIdentity()
  const connection = new VfsRuntimeClient(fs.connect(identity))
  cleanup.push(async () => {
    connection.close()
    await fs.revoke(identity)
    fs.reap(identity)
  })
  return connection.client
}

async function mount(disk?: FaultingMemoryDisk, noexec = false) {
  const joined = Promise.withResolvers<void>()
  let count = 0
  class Kernel extends kernelWorkerClass({ host: memoryDisks(disk) }) {
    override deliver(data: unknown): void {
      super.deliver(data)
      if (
        data &&
        typeof data === "object" &&
        "type" in data &&
        data.type === LazyPathEventType.PENDING &&
        ++count === 2
      )
        joined.resolve()
    }
  }
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: () => new Kernel() as unknown as Worker,
  })
  cleanup.push(() => fs.dispose())
  await fs.ready()
  const common = { at: "/mnt", createMountPoint: true, noexec }
  await fs.mounts.mount(
    disk ? { ...common, type: "diskfs", workspace: "pending" } : { ...common, type: "tmpfs" },
  )
  const root = await fs.root("/mnt")
  cleanup.push(() => root.close())
  return { fs, root, client: guest(fs), joined: joined.promise }
}

async function stage(root: RootedFilesystem, content = bytes) {
  const file = await root.stageFile()
  await file.write(content)
  await file.finish()
  return file
}

async function fill(root: RootedFilesystem, file: PendingIdentity, content = bytes) {
  await root.fillPending(file, await stage(root, content), visible)
}

for (const driver of ["tmpfs", "diskfs"]) {
  const setup = (noexec = false) =>
    mount(driver === "diskfs" ? new FaultingMemoryDisk() : undefined, noexec)

  test(driver + " serves real metadata before, during and after a shared download", async () => {
    const { fs, root, client } = await setup()
    const other = guest(fs)
    const requested = Promise.withResolvers<PendingIdentity>()
    let calls = 0
    const downloads: AbortSignal[] = []
    fs.servePending(async (file, signal) => {
      downloads.push(signal)
      calls++
      requested.resolve(file)
      await neverSettles()
    })
    await root.createPending("tool", options())
    await root.link("tool", "alias")
    await root.symlink("alias", "link")
    await expect(root.createPending("tool", options())).rejects.toMatchObject({
      errno: Errno.EEXIST,
    })
    const before = await client.stat(path)
    expect(before).toMatchObject({ size: BigInt(bytes.length), mode: 0o755, nlink: 2n })
    expect(before.blocks).toBeGreaterThan(0n)
    expect(await fs.stat(path)).toMatchObject({ pending: true })
    expect(await fs.probeExecutable(link)).toMatchObject({
      pending: true,
      prefix: new Uint8Array(0),
    })
    expect((await client.stat(link, false)).kind).toBe("symlink")
    expect(await client.readlink(link)).toEqual(new TextEncoder().encode("alias"))
    expect((await client.readdir("/mnt")).find((e) => e.ino === before.ino)?.kind).toBe("file")
    const pathFd = await client.open(link, { access: "path" })
    expect((await client.fstat(pathFd)).ino).toBe(before.ino)
    const upgrade = await client.invokeAsync(
      VfsOpcode.OPENAT,
      OpenFlagBit.EMPTY_PATH,
      BigInt(pathFd),
      0n,
      0n,
    )
    expect(upgrade.errno).toBe(Errno.EBADF)
    await client.closeFd(pathFd)
    await expect(client.open(path, { access: "write" })).rejects.toMatchObject({
      errno: Errno.EACCES,
    })
    const access = await client.invokeAsync(
      VfsOpcode.ACCESS_AT,
      StatFlagBit.FOLLOW | StatFlagBit.ROOTED,
      -1n,
      1n,
      0n,
      new TextEncoder().encode(path),
    )
    expect(access.errno).toBe(0)
    const probe = await client.invokeAsync(
      VfsOpcode.PROBE,
      ProbeFlagBit.ALLOW_ABSOLUTE | ProbeFlagBit.ROOTED,
      -1n,
      0n,
      0n,
      encodeProbePayload([link]),
    )
    expect(probe.payload[0]).toBe(ProbeStatus.FILE)
    await expect(client.open(alias, { access: "read", directory: true })).rejects.toMatchObject({
      errno: Errno.ENOTDIR,
    })
    await expect(
      client.open(alias, { access: "write", create: true, exclusive: true }),
    ).rejects.toMatchObject({ errno: Errno.EEXIST })
    await expect(root.readFile("tool")).rejects.toMatchObject({ code: "CONTENT_PENDING" })
    await expect(root.openRevision("link")).rejects.toMatchObject({ code: "CONTENT_PENDING" })
    await expect(fs.readFile(path)).rejects.toMatchObject({ code: "CONTENT_PENDING" })
    expect(calls).toBe(0)
    const opening = client.open(link, { access: "read", create: true })
    const file = await requested.promise
    const lease = fs.acquireExecutableLease(alias)
    expect(file).toMatchObject({ ino: before.ino, sha256: options().sha256 })
    expect(await other.stat(path)).toEqual(before)
    await root.mkdir("unrelated")
    await root.rename("tool", "renamed")
    await root.chmod("renamed", 0o747)
    await root.setTimes("alias", { mtimeNs: 123456000000n })
    const current = await other.stat(alias)
    const { pending, ...expected } = await root.stat("renamed")
    expect(pending).toBe(true)
    await fill(root, file)
    const fd = await opening
    const after = await client.fstat(fd)
    expect({ ...after, version: { ...after.version, entry: current.version.entry } }).toEqual(
      current,
    )
    expect(await root.stat("renamed")).toEqual(expected)
    const out = new Uint8Array(bytes.length)
    expect(await client.read(fd, out)).toBe(bytes.length)
    expect(out).toEqual(bytes)
    await client.closeFd(fd)
    const acquired = await lease
    expect(acquired?.prefix).toEqual(bytes.slice(0, 260))
    await fs.releaseExecutableLease(acquired!.leaseId)
    expect(downloads.map((signal) => signal.aborted)).toEqual([false])
    expect((await fs.probeExecutable(link))?.pending).toBeUndefined()
    expect(calls).toBe(1)
  })

  test(
    driver + " validates size and digest, keeps a failed fill pending and refuses stale stages",
    async () => {
      const { root, client } = await setup()
      await root.createPending("tool", options())
      const file = await root.stat("tool")
      for (const data of [bytes.slice(1), new Uint8Array(bytes.length)]) {
        const bad = await stage(root, data)
        await expect(root.fillPending(file, bad, visible)).rejects.toMatchObject({
          errno: Errno.EIO,
        })
        await bad.abort()
        expect(await root.stat("tool")).toEqual(file)
      }
      await expect(client.open(path, { access: "read" })).rejects.toMatchObject({
        errno: Errno.EIO,
      })
      await fill(root, file)
      const stale = await stage(root)
      await expect(root.fillPending(file, stale, visible)).rejects.toMatchObject({
        errno: Errno.ESTALE,
      })
      await stale.abort()
      expect((await root.readFile("tool")).bytes).toEqual(bytes)
    },
  )

  test(
    driver + " propagates download errors and retries append without losing old bytes",
    async () => {
      const { root, fs, client } = await setup()
      await root.createPending("tool", options(bytes, 0o777))
      let calls = 0
      fs.servePending(async (file) => {
        calls++
        if (calls === 1) throw new Error("network")
        if (calls === 2) throw new VfsErrnoError(Errno.ENOSPC)
        if (calls === 3) return
        if (calls === 4) throw new VfsErrnoError(Errno.ENOENT)
        await fill(root, file)
      })
      for (const errno of [Errno.EIO, Errno.ENOSPC, Errno.EIO, Errno.EIO]) {
        await expect(client.open(path, { access: "write" })).rejects.toMatchObject({ errno })
        expect((await root.stat("tool")).pending).toBe(true)
      }
      const fd = await client.open(path, { access: "write", append: true })
      await client.write(fd, bytes)
      await client.closeFd(fd)
      expect((await root.readFile("tool")).bytes).toEqual(
        new Uint8Array(Array.from(bytes).concat(Array.from(bytes))),
      )
      expect(calls).toBe(5)
    },
  )

  test(driver + " zero truncate cancels a pending open and discards the late result", async () => {
    const { root, fs, client } = await setup()
    const other = guest(fs)
    const requested = Promise.withResolvers<AbortSignal>()
    fs.servePending(async (_, signal) => {
      requested.resolve(signal)
      await neverSettles()
    })
    await root.createPending("tool", options(bytes, 0o777))
    const file = await root.stat("tool")
    const waiting = client.open(path, { access: "read" })
    const signal = await requested.promise
    await other.truncate(path, 0n)
    const fd = await waiting
    expect((await client.fstat(fd)).size).toBe(0n)
    await client.closeFd(fd)
    expect(signal.aborted).toBe(true)
    const late = await stage(root)
    await expect(root.fillPending(file, late, visible)).rejects.toMatchObject({
      errno: Errno.ESTALE,
    })
    await late.abort()
    expect((await root.readFile("tool")).bytes).toHaveLength(0)
  })

  test(
    driver + " rewalks an unlinked or replaced name without waiting for the handler",
    async () => {
      const { root, fs, client } = await setup()
      for (const replace of [false, true]) {
        await root.createPending("tool", options())
        const old = await root.stat("tool")
        const requested = Promise.withResolvers<void>()
        const registration = fs.servePending(async () => {
          requested.resolve()
          await neverSettles()
        })
        const opening = client.open(path, { access: "read" })
        await requested.promise
        if (replace) {
          await root.replaceFile("tool", await stage(root, bytes.slice(1)), {
            ...visible,
            operation: "replace",
          })
          const fd = await opening
          expect((await client.fstat(fd)).ino).not.toBe(old.ino)
          await client.closeFd(fd)
        } else {
          const removed = opening.catch((error: unknown) => error)
          await root.unlink("tool")
          expect(await removed).toMatchObject({ errno: Errno.ENOENT })
        }
        const late = await stage(root)
        await expect(root.fillPending(old, late, visible)).rejects.toMatchObject({
          errno: Errno.ESTALE,
        })
        await late.abort()
        registration.dispose()
      }
    },
  )

  test(
    driver +
      " append with truncation skips download, nonzero truncate and read-write preserve content",
    async () => {
      const { root, fs, client } = await setup()
      let calls = 0
      fs.servePending(async (file) => {
        calls++
        await fill(root, file)
      })
      await root.createPending("tool", options(bytes, 0o777))
      const empty = await client.open(path, { access: "write", append: true, truncate: true })
      await client.closeFd(empty)
      expect(calls).toBe(0)
      expect((await root.readFile("tool")).bytes.byteLength).toBe(0)
      await root.createPending("alias", options(bytes, 0o777))
      await client.truncate(alias, 21n)
      expect((await root.readFile("alias")).bytes).toEqual(bytes.slice(0, 21))
      await root.createPending("link", options(bytes, 0o777))
      const fd = await client.open(link, { access: "readwrite" })
      await client.write(fd, new Uint8Array([1]))
      await client.closeFd(fd)
      const changed = bytes.slice()
      changed[0] = 1
      expect((await root.readFile("link")).bytes).toEqual(changed)
      expect(calls).toBe(2)
    },
  )

  test(
    driver + " keeps a named file pending across cancellation until another reader fills it",
    async () => {
      const { root, fs, client, joined } = await setup()
      const other = guest(fs)
      await root.createPending("tool", options())
      await root.link("tool", "alias")
      const entered = Promise.withResolvers<AbortSignal>()
      let calls = 0
      fs.servePending(async (_, signal) => {
        calls++
        entered.resolve(signal)
        await neverSettles()
      })
      const first = client.open(path, { access: "read" })
      const signal = await entered.promise
      const second = other.open(alias, { access: "read" })
      await joined
      client.requestCancel()
      await expect(first).rejects.toMatchObject({ errno: Errno.EINTR })
      expect(signal.aborted).toBe(false)
      await fill(root, await root.stat("tool"))
      await other.closeFd(await second)
      expect(calls).toBe(1)
    },
  )

  test(
    driver + " guest fused read waits for the whole file while host reads fail promptly",
    async () => {
      const { root, fs, client } = await setup()
      await root.createPending("tool", options())
      fs.servePending((file) => fill(root, file))
      await expect(root.open("tool", { access: "read" })).rejects.toMatchObject({
        code: "CONTENT_PENDING",
      })
      expect((await client.readFile(path)).bytes).toEqual(bytes)
    },
  )

  test(driver + " refuses non-executable files before invoking the handler", async () => {
    const { root, fs } = await setup(true)
    await root.createPending("tool", options())
    let calls = 0
    fs.servePending(async () => {
      calls++
    })
    await expect(fs.probeExecutable(path)).rejects.toThrow()
    await expect(fs.acquireExecutableLease(path)).rejects.toThrow()
    expect(calls).toBe(0)
  })
}

test("diskfs reopens a pending inode, then the same inode with all its bytes", async () => {
  const disk = new FaultingMemoryDisk()
  const { root } = await mount(disk)
  await root.createPending("tool", options())
  await root.sync()
  const original = await root.stat("tool")
  const image = disk.cloneAfterCrash()
  const next = await mount(image)
  const pending = await next.root.stat("tool")
  expect({ ...pending, dev: original.dev }).toEqual(original)
  const staged = await stage(next.root)
  const during = await mount(image.cloneAfterCrash())
  expect((await during.root.stat("tool")).pending).toBe(true)
  await next.root.fillPending(original, staged, durable)
  const complete = await mount(image.cloneAfterCrash())
  expect((await complete.root.stat("tool")).version).toEqual(original.version)
  expect((await complete.root.readFile("tool")).bytes).toEqual(bytes)
})

async function volume(driver: TmpfsDriver | DiskfsDriver, engine = new VfsEngine()) {
  await engine.mount({ at: "/", driver })
  const root = new PublicRootedHandle(
    Symbol("owner"),
    engine,
    await engine.openRoot("/"),
    driver,
    new Map(),
  )
  cleanup.push(() => root.close())
  return root
}

for (const driver of ["tmpfs", "diskfs"]) {
  test(
    driver + " rejects reads below open, including revision pins and nonzero truncation",
    async () => {
      const storage =
        driver === "tmpfs"
          ? new TmpfsDriver()
          : await DiskfsDriver.open(new FaultingMemoryDisk(), { formatIfEmpty: true })
      cleanup.push(() => storage.release())
      const root = await volume(storage)
      await root.createPending("tool", options())
      const { ino } = await root.stat("tool")
      await expect(
        storage.readRange(ROOT_CALLER, ino, 0n, new Uint8Array(1)),
      ).rejects.toMatchObject({ errno: Errno.EIO })
      await expect(storage.captureRevision(ROOT_CALLER, ino)).rejects.toMatchObject({
        errno: Errno.EIO,
      })
      await expect(
        storage.apply(ROOT_CALLER, { kind: "truncate", inode: ino, size: 1n }),
      ).rejects.toMatchObject({ errno: Errno.EIO })
      await expect(
        storage.apply(ROOT_CALLER, { kind: "write", inode: ino, bytes, offset: 0n, append: false }),
      ).rejects.toMatchObject({ errno: Errno.EIO })
      expect((await root.stat("tool")).pending).toBe(true)
    },
  )

  test(driver + " fills short files and checks root confinement after a rename", async () => {
    const { root, fs } = await mount(driver === "diskfs" ? new FaultingMemoryDisk() : undefined)
    const tiny = bytes.slice(0, 4)
    await root.mkdir("dir")
    const sub = await fs.root("/mnt/dir")
    cleanup.push(() => sub.close())
    await sub.createPending("small", options(tiny))
    const file = await sub.stat("small")
    expect(file.blocks).toBeGreaterThan(0n)
    const content = await stage(sub, tiny)
    await root.rename("dir/small", "moved")
    await expect(sub.fillPending(file, content, visible)).rejects.toMatchObject({
      errno: Errno.ESTALE,
    })
    await root.link("moved", "dir/another")
    await sub.fillPending(file, content, visible)
    expect((await root.readFile("moved")).bytes).toEqual(tiny)
    expect((await root.stat("moved")).blocks).toBe(file.blocks)
  })
}

test("diskfs ENOSPC before the root barrier keeps the finished stage reusable", async () => {
  const disk = new FaultingMemoryDisk()
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true })
  cleanup.push(() => driver.release())
  const root = await volume(driver)
  await root.createPending("tool", options())
  await root.sync()
  const file = await root.stat("tool")
  const content = await stage(root)
  disk.faults.quotaExceededBlocks = 0
  try {
    await expect(root.fillPending(file, content, durable)).rejects.toMatchObject({
      errno: Errno.ENOSPC,
    })
  } finally {
    delete disk.faults.quotaExceededBlocks
  }
  expect(await root.stat("tool")).toEqual(file)
  await root.fillPending(file, content, durable)
  expect((await root.readFile("tool")).bytes).toEqual(bytes)
})

for (const fault of [
  "failDataFlush",
  "failMetaWrite",
  "tearMetaSlotNext",
  "failMetaFlush",
] as const) {
  test("diskfs drops an interrupted fill after " + fault, async () => {
    const disk = new FaultingMemoryDisk()
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true })
    cleanup.push(() => driver.release().catch(() => {}))
    const root = await volume(driver)
    await root.createPending("tool", options())
    await root.sync()
    const before = await root.stat("tool")
    const content = await stage(root)
    disk.faults[fault] = true
    await expect(root.fillPending(before, content, durable)).rejects.toMatchObject({
      errno: Errno.EIO,
    })
    const next = await DiskfsDriver.open(disk.cloneAfterCrash())
    cleanup.push(() => next.release())
    const after = await volume(next)
    expect({ ...(await after.stat("tool")), dev: before.dev }).toEqual(before)
    await expect(after.openRevision("tool")).rejects.toMatchObject({ code: "CONTENT_PENDING" })
    await after.fillPending(before, await stage(after), durable)
    expect((await after.readFile("tool")).bytes).toEqual(bytes)
  })
}

test("a pending lookup that finishes after a fill cannot start another download", async () => {
  const engine = new VfsEngine()
  const driver = new TmpfsDriver()
  cleanup.push(() => driver.release())
  const root = await volume(driver, engine)
  await root.createPending("tool", options())
  const file = await root.stat("tool")
  let requests = 0
  const registry = {
    isEmpty: true,
    epoch: 0,
    match: () => undefined,
    materialize: async () => {},
    servePending: async () => {
      requests++
    },
  }
  let walks = 0
  const read = async () => {
    try {
      return await root.readFile("tool")
    } catch (error) {
      // The second walk is subscribed. Complete the first reader's fill while
      // this reader still has the pending result from that walk.
      if (++walks === 2) await fill(root, file)
      throw error
    }
  }
  const result = await withPendingContent(engine, registry, undefined, Errno.EINTR, read)
  expect(result.bytes).toEqual(bytes)
  expect(requests).toBe(0)
})

test("a successful remote fill releases its stage and a refused fill leaves it usable", async () => {
  const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), { formatIfEmpty: true })
  cleanup.push(() => driver.release())
  const table = new RemoteObjectTable()
  const client = new RemoteObjectClient((id, method, args) => table.call(id, method, args))
  const local = await volume(driver)
  const root = client.revive(table.encode(local)) as RootedFilesystem
  await root.createPending("tool", options())
  const file = await root.stat("tool")
  const content = await stage(root)
  const handle = client.handleOf(content)
  const wrong = { ...file, ino: file.ino + 1n }
  await expect(root.fillPending(wrong, content, durable)).rejects.toMatchObject({
    errno: Errno.ESTALE,
  })
  expect(table.get(handle)).toBeDefined()
  await root.fillPending(file, content, durable)
  expect((await root.readFile("tool")).bytes).toEqual(bytes)
  await root.close()
  expect(() => table.get(handle)).toThrow("Unknown or released kernel object")
  await content.abort()
})

test("a prefix materializer cannot inherit the download for an unlinked file", async () => {
  const { root, fs, client } = await mount()
  await root.createPending("tool", options())
  const started = Promise.withResolvers<AbortSignal>()
  fs.servePending((_, signal) => {
    started.resolve(signal)
    return neverSettles()
  })
  const prefix = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const registration = fs.registerLazyPaths({ prefixes: ["/mnt"] }, async () => {
    prefix.resolve()
    await release.promise
  })
  const open = client.open(path, { access: "read" })
  const downloading = await started.promise
  await root.unlink("tool")
  await prefix.promise
  const obsolete = downloading.aborted
  release.resolve()
  await expect(open).rejects.toMatchObject({ errno: Errno.ENOENT })
  registration.dispose()
  expect(obsolete).toBe(true)
})

test(
  "a replacement FIFO drops the last download waiter before rendezvous",
  async () => {
    await withRelayLanes(
      async (lanes) => {
        const root = await lanes.sharedFs.root("/")
        expect(lanes.mkfifo("pipe")).toBe(SUCCESS)
        const started = Promise.withResolvers<AbortSignal>()
        lanes.sharedFs.servePending((_, signal) => {
          started.resolve(signal)
          return neverSettles()
        })
        await root.createPending("tool", options())
        const opening = lanes.b.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "tool",
          rights: PIPE_READ_RIGHTS,
        })
        const downloading = await started.promise
        const creating = Promise.withResolvers<void>()
        lanes.beforeNextCreate(creating.resolve)
        await root.rename("pipe", "tool")
        await creating.promise
        const obsolete = downloading.aborted
        const { lane } = await lanes.laneOfA()
        const writer = await lane.run<OpenResult>(RelayLaneOp.OPEN, 0, {
          text: "tool",
          rights: PIPE_WRITE_RIGHTS,
        })
        expect(writer.errno).toBe(SUCCESS)
        expect((await opening).errno).toBe(SUCCESS)
        expect(await lane.run(RelayLaneOp.CLOSE, writer.fd)).toEqual({ errno: SUCCESS })
        await root.close()
        expect(obsolete).toBe(true)
      },
      { fifos: true },
    )
  },
  TEST_CAP_MS,
)
