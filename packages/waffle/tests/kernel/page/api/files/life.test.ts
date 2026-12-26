/** What the page says of its files from the start to the end, what the disk has of them, and calls that others disturb. */
import { afterAll, expect, test } from "bun:test"
import { DurableWriteError } from "../../../../../kernel/page/types/files.ts"
import { Errno, isVfsErrnoError } from "../../../../../vfs/errno.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import type { TellStage } from "../../../../../kernel/page/api/life/stages.ts"
import type { Machine } from "../../../../../kernel/page/api/page.ts"
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import { OwnerLossReason, VfsErrorCode } from "../../../../../vfs/runtime-error.ts"
import { installImage } from "../../../../../kernel/late/system-image.ts"
import { setFileState } from "../../../../../store/disk/disk-hold.ts"
import { RuntimeStartupStage } from "../../../../../vfs/shared/startup-stage.ts"
import {
  DISK_OWNER,
  FileState,
  isDirty,
  type KernelLayout,
  loseDisk,
  ROOT_INO,
  Volumes,
} from "../../../core.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { machineOf } from "../life/machine.ts"
import { type Rivalry, Turn } from "../lock-rival.ts"
import { Disk, errnoOf, fileRuntime } from "./file-runtime.ts"

const encoder = new TextEncoder()
/** The disk never gets this far. */
const UNREACHED = 1_000_000
/** Longer than the page takes to look by itself. */
const LOOK_MS = 300
/** The page would have noticed something by then. */
const QUIET_MS = 30
const PERSISTENT: RuntimeOptions = { filesystem: { storage: "opfs" } }

test("the state goes from opening over ready to disposed", async () => {
  const { runtime, filesystem } = await fileRuntime()
  const seen: string[] = []
  expect(filesystem.state).toEqual({ status: "opening" })
  filesystem.onStateChange = (state) => {
    seen.push(state.status)
    throw new Error("the observer's own")
  }
  const { reportError } = globalThis
  const reported: unknown[] = []
  globalThis.reportError = (error) => reported.push(error)
  await filesystem.ready()
  expect(filesystem.state).toEqual({ status: "ready" })
  expect(Object.isFrozen(filesystem.state)).toBe(true)
  await runtime.dispose()
  globalThis.reportError = reportError
  expect(filesystem.state).toEqual({ status: "disposed" })
  expect(seen).toEqual(["ready", "disposed"])
  expect(reported).toHaveLength(2)
})
test("a start that fails is a state too, with its reason", async () => {
  const reason = new Error("no memory")
  const { filesystem, dispose } = createRuntime({}, () => Promise.reject(reason))
  await expect(filesystem.ready()).rejects.toBe(reason)
  await Promise.allSettled([filesystem.ready()])
  expect(filesystem.state).toEqual({ status: "failed", error: reason })
  await expect(filesystem.readFile("/x")).rejects.toBe(reason)
  await dispose()
  expect(filesystem.state).toEqual({ status: "disposed" })
})
const STARTS: { isTaken: boolean; seen: string[] }[] = [
  { isTaken: true, seen: ["waiting", "ready", "disposed"] },
  { isTaken: false, seen: ["ready", "disposed"] },
]
test.each(STARTS)(
  "a page can show that its start waits for the volume: %p",
  async ({ isTaken, seen }) => {
    const machine = Promise.withResolvers<Machine>()
    let tellStage: TellStage | undefined
    const { filesystem, dispose } = createRuntime(PERSISTENT, (_options, _onError, life) => {
      tellStage = life.tellStage
      return machine.promise
    })
    const states: string[] = []
    filesystem.onStateChange = ({ status }) => void states.push(status)
    if (isTaken) tellStage?.(RuntimeStartupStage.LockWaiting)
    await Bun.sleep(0)
    machine.resolve(machineOf())
    await filesystem.ready()
    // When it takes the volume back later, it is not at its start any more.
    tellStage?.(RuntimeStartupStage.LockWaiting)
    await dispose()
    expect(states).toEqual(seen)
  },
)
test("a page can show that the disk is let go of for a while", async () => {
  const { runtime, filesystem, files } = await fileRuntime({ disk: Disk.CALM, options: PERSISTENT })
  expect(filesystem.vfs).toEqual({
    implementation: "waffle-vfs-opfs",
    persistent: true,
    storage: "opfs",
  })
  await filesystem.ready()
  const lockGrantedAt = filesystem.state.lockGrantedAt!
  expect(filesystem.state).toEqual({ status: "ready", lockGrantedAt })
  const next = (): Promise<unknown> =>
    new Promise((resolve) => (filesystem.onStateChange = resolve))
  const parked = next()
  setFileState(files.w, FileState.CLOSED)
  expect(await parked).toEqual({ status: "ready", lockGrantedAt, parked: true })
  const back = next()
  setFileState(files.w, FileState.RETURNING)
  // Nothing is to come, so there is nothing else to wait for.
  await Bun.sleep(QUIET_MS)
  expect(filesystem.state.parked).toBe(true)
  setFileState(files.w, FileState.OPEN)
  expect(await back).toEqual({ status: "ready", lockGrantedAt })
  await runtime.dispose()
})

test("a durable write is on the disk when it is done", async () => {
  const { runtime, filesystem, files } = await fileRuntime({ disk: Disk.CALM })
  const receipt = await filesystem.writeFileDurable("work/a/file", "kept")
  expect(receipt).toEqual({ path: "/work/a/file", durable: true })
  expect(isDirty(files.w)).toBe(false)
  await filesystem.writeFile("/work/a/file", "also", { durable: true })
  expect(isDirty(files.w)).toBe(false)
  const ifContent = encoder.encode("also")
  await filesystem.writeFile("/work/a/file", "last", { durable: true, ifContent })
  expect(isDirty(files.w)).toBe(false)
  const [disk, ...rest] = await filesystem.sync()
  expect(disk).toMatchObject({ kind: "durable", volume: "0" })
  const others = runtime.mounts.list().slice(1)
  expect(rest.map(({ kind }) => kind)).toEqual(others.map(() => "volatile"))
  await runtime.dispose()
})
test("nothing is written when the disk could not keep it", async () => {
  const { runtime, filesystem, files } = await fileRuntime({ disk: Disk.CALM })
  await filesystem.mkdirp("/work/memory")
  files.actFor(0, 0)
  await files.patient(() => new Volumes(files).mount("/work/memory"))
  for (const path of ["/work/memory/x", "/work/memory/new/x"]) {
    expect(await errnoOf(filesystem.writeFile(path, "x", { durable: true }))).toBe(Errno.ENOTSUP)
    const error = await filesystem.writeFileDurable(path, "x").catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(DurableWriteError)
    expect(error).toMatchObject({ path, cause: { errno: Errno.ENOTSUP } })
  }
  expect(await filesystem.listFiles("/work/memory")).toEqual([])
  const wrong = { mode: -1 }
  await expect(filesystem.writeFileDurable("/work/x", "x", wrong)).rejects.toMatchObject({
    name: "DurableWriteError",
    cause: { name: "RangeError" },
  })
  await runtime.dispose()
})
test("a link that leads into memory cannot be written durably", async () => {
  const { runtime, filesystem, files } = await fileRuntime({ disk: Disk.CALM })
  await filesystem.mkdirp("/work/memory")
  files.actFor(0, 0)
  await files.patient(() => new Volumes(files).mount("/work/memory"))
  files.actFor(0, 0)
  await files.patient(() => files.symlink("/work/memory/new", ROOT_INO, "/work/link"))
  expect(await errnoOf(filesystem.writeFile("/work/link", "x", { durable: true }))).toBe(
    Errno.ENOTSUP,
  )
  await filesystem.writeFile("/work/link", "x")
  await runtime.dispose()
})
test("a full disk never says that something is saved", async () => {
  const file = new MemoryFile()
  const { runtime, filesystem } = await fileRuntime({ disk: Disk.CALM, file })
  await filesystem.writeFileDurable("/work/first", "1")
  file.isDiskFull = true
  await expect(filesystem.writeFileDurable("/work/second", "2")).rejects.toMatchObject({
    name: "DurableWriteError",
    cause: { errno: Errno.ENOSPC },
  })
  expect(await errnoOf(filesystem.sync())).toBe(Errno.ENOSPC)
  file.isDiskFull = false
  await filesystem.writeFileDurable("/work/third", "3")
  // What the next page finds when this one is gone now.
  const crashed = new MemoryFile(file.crashed(() => false))
  await runtime.dispose()
  const next = await fileRuntime({ disk: Disk.CALM, file: crashed })
  expect(await next.filesystem.readText("/work/first")).toBe("1")
  expect(await next.filesystem.readText("/work/third")).toBe("3")
  await next.runtime.dispose()
})
test("files in memory have nothing to wait for, and are not durable", async () => {
  const { runtime, filesystem } = await fileRuntime()
  const all = await filesystem.sync()
  expect(all.map(({ kind }) => kind)).toEqual(runtime.mounts.list().map(() => "volatile"))
  expect(filesystem.state).toEqual({ status: "ready" })
  expect(await errnoOf(filesystem.writeFile("/work/x", "x", { durable: true }))).toBe(Errno.ENOTSUP)
  expect(await filesystem.stat("/work/x")).toBeUndefined()
  await runtime.dispose()
})
const LOST = { name: "VfsError", code: VfsErrorCode.OwnerLost }
test("a call that waits for the disk hears that the volume is lost", async () => {
  const { runtime, filesystem, files } = await fileRuntime({ disk: Disk.CALM })
  await filesystem.writeFile("/work/file", "x")
  const ask = files.askSync.bind(files)
  const asked = Promise.withResolvers<void>()
  files.askSync = () => {
    asked.resolve()
    // Nobody is there who could answer this one.
    return ask() + UNREACHED
  }
  const saved = errnoOf(filesystem.sync())
  await asked.promise
  loseDisk(files.w, files.at, DISK_OWNER + 1)
  expect(await saved).toMatchObject(LOST)
  files.askSync = ask
  await runtime.dispose().catch(() => {})
})
test("once the volume is lost every call says so, also one that needs no disk, and the state has the reason", async () => {
  const { runtime, filesystem, files, life } = await fileRuntime({
    disk: Disk.CALM,
    options: PERSISTENT,
  })
  await filesystem.writeFile("/work/file", "x")
  const folder = await filesystem.root("/work")
  const seen: string[] = []
  filesystem.onStateChange = ({ status }) => void seen.push(status)
  filesystem.onOwnershipLost = () => void seen.push(`told when ${filesystem.state.status}`)
  // In the order of the system: the disk Worker marks its end, and then the page hears of it.
  setFileState(files.w, FileState.CLEARED)
  loseDisk(files.w, files.at, DISK_OWNER + 1)
  const atOnce = await errnoOf(filesystem.readFile("/work/file"))
  life!.ownership.lose({ reason: OwnerLossReason.StorageLost, message: "it is not there" })
  const calls = [
    filesystem.ready(),
    filesystem.readFile("/work/file"),
    filesystem.stat("/work/file"),
    filesystem.listFiles("/tmp"),
    filesystem.writeFile("/tmp/new", "x"),
    filesystem.remove("/work/file"),
    filesystem.sync(),
    filesystem.root("/work"),
    folder.readFile("file"),
    runtime.mounts.mount({ at: "/work/memory", type: "tmpfs" }),
  ]
  for (const error of [atOnce].concat(await Promise.all(calls.map(errnoOf))))
    expect(error).toMatchObject(LOST)
  expect(String(atOnce)).toContain("The site's data was cleared")
  expect(filesystem.state).toMatchObject({
    status: "failed",
    error: { ...LOST, message: "it is not there" },
  })
  // A file that is let go of makes the state change otherwise, and means nothing any more.
  setFileState(files.w, FileState.CLOSED)
  await Bun.sleep(LOOK_MS)
  await runtime.dispose().catch(() => {})
  expect(seen).toEqual(["failed", "told when failed", "disposed"])
})
test("a start that finds its volume lost at its end rejects with that, although nobody has told the page yet", async () => {
  const { runtime, filesystem, files } = await fileRuntime({ disk: Disk.CALM, options: PERSISTENT })
  const seen: string[] = []
  filesystem.onStateChange = ({ status }) => void seen.push(status)
  filesystem.onOwnershipLost = ({ reason }) => void seen.push(reason)
  // The machine is there, and the start goes on with what it does after that.
  setFileState(files.w, FileState.CLEARED)
  loseDisk(files.w, files.at, DISK_OWNER + 1)
  const error = await errnoOf(filesystem.ready())
  expect(error).toMatchObject(LOST)
  expect(String(error)).toContain("The site's data was cleared")
  expect([filesystem.ownershipLost, seen]).toEqual([true, ["failed", "storage-lost"]])
  await runtime.dispose()
})
test("files that were only in memory are no volume, so without their Worker the disk has failed", async () => {
  const { runtime, filesystem, files } = await fileRuntime()
  await filesystem.writeFile("/work/file", "x")
  loseDisk(files.w, files.at, DISK_OWNER + 1)
  // What the page still has in its memory is as good as before.
  expect(await filesystem.readText("/work/file")).toBe("x")
  expect(await errnoOf(filesystem.sync())).toBe(Errno.EIO)
  await runtime.dispose().catch(() => {})
})

test("the end waits for calls that run, and refuses later ones", async () => {
  const { runtime, filesystem, files, open } = await fileRuntime({ disk: Disk.FORGETFUL })
  await filesystem.ready()
  const bytes = new Uint8Array(1_000_000).fill(7)
  const writes = ["a", "b", "c"].map((name) => filesystem.writeFile(`/work/${name}`, bytes))
  runtime.onDispose(() => filesystem.writeFile("/work/last", "in a hook"))
  await Promise.all([runtime.dispose(), ...writes])
  expect(open()).toBe(0)
  const size = await files.patient(() => {
    const handle = files.open(1, "/work/last", 1024, 0)
    return handle < 0 ? handle : files.size(handle)
  })
  expect(size).toBe("in a hook".length)
  for (const call of [
    () => filesystem.readFile("/work/a"),
    () => filesystem.writeFile("/work/a", "x"),
    () => filesystem.remove("/work/a"),
    () => filesystem.sync(),
  ])
    await expect(call()).rejects.toThrow("Runtime is disposed")
})
test("a page that goes on asking does not keep the runtime from its end", async () => {
  const { runtime, filesystem } = await fileRuntime({ disk: Disk.FORGETFUL })
  await filesystem.writeFile("/work/file", new Uint8Array(500_000))
  const ask = async (): Promise<unknown> => {
    try {
      for (;;) await filesystem.readFile("/work/file")
    } catch (error) {
      return error
    }
  }
  // One of them always runs.
  const asked = Array.from({ length: 3 }, ask)
  await runtime.dispose()
  for (const error of await Promise.all(asked))
    expect(String(error)).toContain("Runtime is disposed")
})
test("an observer that fails later disturbs nobody", async () => {
  const unheard: unknown[] = []
  const hear = (reason: unknown): void => void unheard.push(reason)
  process.on("unhandledRejection", hear)
  const onStateChange = (): Promise<void> => Promise.reject(new Error("the observer's own"))
  const { runtime, filesystem } = await fileRuntime()
  filesystem.onStateChange = onStateChange
  await filesystem.ready()
  await runtime.dispose()
  await Bun.sleep(0)
  process.off("unhandledRejection", hear)
  expect(filesystem.state).toEqual({ status: "disposed" })
  expect(unheard).toEqual([])
})
test("a call that nobody will answer any more ends with the runtime", async () => {
  const options = { filesystem: { shutdownTimeoutMs: 50 } }
  const { runtime, filesystem, files } = await fileRuntime({ disk: Disk.CALM, options })
  await filesystem.writeFile("/work/file", "x")
  // The disk hears of nothing, as while another tab has it.
  const ask = files.askSync.bind(files)
  files.askSync = () => {
    files.askSync = ask
    return ask() + UNREACHED
  }
  const waiting = filesystem.sync().catch((reason: unknown) => reason)
  await runtime.dispose()
  const error = await waiting
  expect(isVfsErrnoError(error) && error.errno).toBe(Errno.ECANCELED)
  expect(String(error)).toContain("Runtime is disposed")
}, 20_000)

const rival = new Worker(new URL("../lock-rival.ts", import.meta.url))
afterAll(() => rival.terminate())
/** Somebody else takes the lock all the time while `work` runs. */
async function disturbed(
  memory: SharedArrayBuffer,
  at: KernelLayout,
  work: () => Promise<void>,
): Promise<void> {
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  rival.postMessage({ memory, at, state } satisfies Rivalry)
  while (Atomics.load(state, 0) === Turn.NOT_YET) await Bun.sleep(0)
  try {
    await work()
  } finally {
    Atomics.store(state, 0, Turn.OVER)
  }
}
test("no file stays open when others take the lock between any two steps", async () => {
  const { runtime, filesystem, memory, at, open } = await fileRuntime()
  await filesystem.ready()
  const before = open()
  await disturbed(memory, at, async () => {
    for (let round = 0; round < 5; round++) {
      const directory = `/work/${round}`
      const path = `${directory}/deep/file`
      const ifContent = encoder.encode(String(round))
      await filesystem.writeFile(path, String(round))
      expect(await filesystem.readText(path)).toBe(String(round))
      await filesystem.writeFile(path, "next", { ifContent })
      expect((await filesystem.lookup(directory))?.kind).toBe("dir")
      expect(await filesystem.listFiles(directory)).toHaveLength(1)
      expect(await filesystem.remove(directory)).toBe(true)
    }
  })
  expect(open()).toBe(before)
  await runtime.dispose()
}, 60_000)
test("a start leaves no directory open when others take the lock while it lists one", async () => {
  const tool = encoder.encode("a program")
  const { runtime, filesystem, files, others, image, open } = await fileRuntime({ tool })
  await filesystem.ready()
  const before = open()
  others.lock.mayPark = true
  const readdir = files.readdir.bind(files)
  let taken = 0
  files.readdir = (...args) => {
    files.readdir = readdir
    others.lock.take()
    taken++
    setTimeout(() => others.lock.drop())
    return readdir(...args)
  }
  await installImage(files, image)
  expect(taken).toBe(1)
  expect(open()).toBe(before)
  await runtime.dispose()
})
