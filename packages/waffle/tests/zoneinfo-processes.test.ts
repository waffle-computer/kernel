import { afterEach, describe, expect, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import { readZoneTzif } from "../core/tz/index.js"
import type { WatchBatch } from "../index.js"
import { Errno } from "../vfs/errno.js"
import { ForkExitMode } from "../vfs/kernel/fork-exit-mode.js"
import { slotTableByteLength } from "../vfs/kernel/index.js"
import { MAX_OPEN_FDS_PER_PROCESS } from "../vfs/kernel/ofd.js"
import { ZoneinfoDriver } from "../vfs/shared/zoneinfofs.js"
import { VfsGuestClient } from "../vfs/transport/index.js"
import type { CallerContext } from "../vfs/types.js"
import { catalogMountHarness, rejection } from "./fixtures/catalog-mount-harness.js"
import { testOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { createKernelEnv, makeLaneSab, type KernelEnv } from "./helpers/authority-kernel-env.js"

const { cleanup } = catalogMountHarness(afterEach)

const ZONES = "/usr/share/zoneinfo"
const text = new TextDecoder()

async function memoryFilesystem(): Promise<SharedFilesystem> {
  const fs = new SharedFilesystem({
    storage: "memory",
    timezone: "Asia/Tokyo",
    opfsIo: testOpfsWorker,
    worker: () => new (kernelWorkerClass())() as unknown as Worker,
  })
  cleanup.push(() => fs.dispose())
  await fs.ready()
  return fs
}

async function expectZones(fs: SharedFilesystem): Promise<void> {
  expect(await fs.readFile(`${ZONES}/Asia/Tokyo`)).toEqual((await readZoneTzif("Asia/Tokyo"))!)
}

describe("mount operations", () => {
  test("cannot take the served zone data away by a guessed ID", async () => {
    const fs = await memoryFilesystem()
    await expectZones(fs)
    const listed = new Set(fs.mounts.list().map(({ id }) => id))
    const guesses = Array.from({ length: 64 }, (_, key) => `mnt-${key}`)
    const zones = await fs.root(ZONES)
    cleanup.push(() => zones.close())
    for (const id of guesses.filter((guess) => !listed.has(guess))) {
      for (const options of [undefined, { detach: true }])
        expect(await rejection(fs.mounts.unmount(id, options))).toMatchObject({
          errno: Errno.ENOENT,
        })
    }
    await expectZones(fs)
  })

  test("can bind the served directory elsewhere and remove that bind", async () => {
    const fs = await memoryFilesystem()
    const zones = await fs.root(ZONES)
    const root = await fs.root("/")
    await root.mkdir("zones")
    await root.close()
    const bound = await fs.mounts.bind(zones, "/zones", { readOnly: true })
    expect(await fs.readFile("/zones/Asia/Tokyo")).toEqual((await readZoneTzif("Asia/Tokyo"))!)
    await fs.mounts.unmount(bound.id)
    await zones.close()
    expect(await fs.readFile("/zones/Asia/Tokyo")).toBeUndefined()
    await expectZones(fs)
  })
})

interface Watching {
  names(): readonly (string | null)[]
  /** Resolves once an event names `name`; the test's own cap turns a missing one into a failure. */
  saw(name: string): Promise<void>
  readonly closed: Promise<void>
  close(): void
}

function watch(fs: SharedFilesystem, path: string): Watching {
  const names: (string | null)[] = []
  const closed = Promise.withResolvers<void>()
  let wake = Promise.withResolvers<void>()
  const handle = fs.watch(path, {
    recursive: true,
    onBatch: (batch: WatchBatch) => {
      names.push(...batch.events.map((event) => event.name))
      wake.resolve()
      wake = Promise.withResolvers()
    },
    onClose: () => closed.resolve(),
  })
  cleanup.push(() => handle.close())
  return {
    names: () => names,
    async saw(name) {
      while (!names.includes(name)) await wake.promise
    },
    closed: closed.promise,
    close: () => handle.close(),
  }
}

describe("watches", () => {
  // The kernel serves one page's requests in order, so a watch asked for first is open first.
  test("inside the served directory stay open and silent, and close", async () => {
    const fs = await memoryFilesystem()
    const zone = watch(fs, `${ZONES}/Asia/Tokyo`)
    const area = watch(fs, `${ZONES}/Asia`)
    const root = watch(fs, "/")
    await fs.writeFile("/marker", "1")
    await root.saw("marker")
    await expectZones(fs)
    expect([zone.names(), area.names()]).toEqual([[], []])
    for (const watching of [zone, area]) {
      watching.close()
      await watching.closed
    }
    await expectZones(fs)
  })

  test("on a missing zone directory follow the served one, and see a real one once it exists", async () => {
    const fs = await memoryFilesystem()
    const served = watch(fs, ZONES)
    const root = watch(fs, "/")
    await fs.writeFile("/marker", "1")
    await root.saw("marker")

    await fs.writeFile(`${ZONES}/UTC`, "mine")
    await root.saw("usr/share/zoneinfo/UTC")
    // A watch holds the directory it was opened on, as inotify does; that one never changes.
    expect(served.names()).toEqual([])

    const real = watch(fs, ZONES)
    const probe = watch(fs, "/")
    await fs.writeFile(`${ZONES}/GMT`, "mine")
    await real.saw("GMT")
    await probe.saw("usr/share/zoneinfo/GMT")
    expect(served.names()).toEqual([])
    served.close()
    await served.closed
    await fs.writeFile(`${ZONES}/EST`, "mine")
    await real.saw("EST")
  })
})

const caller = (contextKey: number): CallerContext => ({ contextKey, uid: 0, gid: 0, umask: 0o022 })

async function kernelWithZones(): Promise<KernelEnv> {
  const env = await createKernelEnv()
  cleanup.push(() => env.dispose())
  env.engine.serveZoneinfo(() => new ZoneinfoDriver())
  return env
}

async function readAll(client: VfsGuestClient, fd: number): Promise<Uint8Array> {
  const buffer = new Uint8Array(4096)
  return buffer.slice(0, await client.readv(fd, [buffer], 0n))
}

/** Attach the pending exec successor `contextKey` of `source` to a lane and publish it. */
async function attachSuccessor(
  env: KernelEnv,
  contextKey: number,
  source: number,
): Promise<VfsGuestClient> {
  const laneId = 900
  const sab = makeLaneSab(env.supervisor.ownerEpoch)
  const slotTable = new SharedArrayBuffer(slotTableByteLength(MAX_OPEN_FDS_PER_PROCESS))
  const channel = new MessageChannel()
  await env.spawns.handle(
    {
      id: 0,
      type: "attachSpawnedLane",
      laneId,
      contextKey,
      sab,
      doorbellPort: channel.port1,
      mode: "adopt",
      sourceContextKey: source,
      parentCaller: caller(source),
      slotTable,
    },
    0,
  )
  await env.spawns.handle({ id: 0, type: "populateExec", laneId, contextKey }, 0)
  await env.spawns.handle({ id: 0, type: "publishProcess", contextKey }, 0)
  const client = new VfsGuestClient({
    laneId,
    sab,
    doorbellPort: channel.port2,
    ownerEpoch: env.supervisor.ownerEpoch,
    caller: caller(contextKey),
    slotTable,
  })
  cleanup.push(() => client.close())
  return client
}

describe("a process whose working directory and open file are zone data", () => {
  const PARENT = 60
  const CHILD = 61
  const SUCCESSOR = 62

  test("passes both to a forked child, whose own moves leave the parent's alone", async () => {
    const env = await kernelWithZones()
    const tokyo = (await readZoneTzif("Asia/Tokyo"))!
    const parent = env.attachGuest(caller(PARENT))
    await parent.client.chdir(`${ZONES}/Asia`)
    const fd = await parent.client.open("Tokyo", { access: "read" })

    const authority = await env.attachAuthority()
    const child = await authority.kernel.forkEnterChild(parent.laneId, CHILD, CHILD)
    // The child runs on its parent's lane until it exits.
    expect(text.decode(await parent.client.getcwd())).toBe(`${ZONES}/Asia`)
    expect(await readAll(parent.client, fd)).toEqual(tokyo)
    const relative = await parent.client.open("../Asia/Tokyo", { access: "read" })
    expect(await readAll(parent.client, relative)).toEqual(tokyo)
    await parent.client.closeFd(fd)
    await parent.client.chdir("/")
    await authority.kernel.forkExitChild(parent.laneId, child, ForkExitMode.EXIT)

    expect(text.decode(await parent.client.getcwd())).toBe(`${ZONES}/Asia`)
    expect(await readAll(parent.client, fd)).toEqual(tokyo)
  })

  test("passes both through exec, even once a real zone directory exists", async () => {
    const env = await kernelWithZones()
    const tokyo = (await readZoneTzif("Asia/Tokyo"))!
    const parent = env.attachGuest(caller(PARENT))
    await parent.client.chdir(`${ZONES}/Asia`)
    const fd = await parent.client.open("Tokyo", { access: "read" })

    await env.processTable.reserveExec(PARENT, SUCCESSOR, { fds: [fd] }, 0)
    const successor = await attachSuccessor(env, SUCCESSOR, PARENT)
    await env.processTable.exitProcess(PARENT)
    expect(text.decode(await successor.getcwd())).toBe(`${ZONES}/Asia`)
    expect(await readAll(successor, fd)).toEqual(tokyo)

    const root = await env.engine.openRoot("/")
    await root.mkdir("usr/share/zoneinfo", { recursive: true })
    expect(await rejection(successor.stat(`${ZONES}/Asia/Tokyo`))).toMatchObject({
      errno: Errno.ENOENT,
    })
    // What the process already holds stays usable, like any directory another one replaced.
    expect(await readAll(successor, fd)).toEqual(tokyo)
    const relative = await successor.open("Tokyo", { access: "read" })
    expect(await readAll(successor, relative)).toEqual(tokyo)
    await root.close()
  })
})
