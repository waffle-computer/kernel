import { afterAll, afterEach, expect, test } from "bun:test"
import { EAGAIN } from "../../../../core/control/errno.ts"
import { Busy, MappingCalls } from "../../../../kernel/shared-memory/calls.ts"
import type { ToPage } from "../../../../kernel/shared-memory/delivery/mail.ts"
import { drive, pause } from "../../../../kernel/shared-memory/sweep/steps.ts"
import { PartKeeper } from "../../../../kernel/shared-memory/sweep/keeper.ts"
import { askDisk } from "../../../../kernel/shared-memory/sweep/needs.ts"
import { PartRows } from "../../../../kernel/shared-memory/sweep/rows.ts"
import { mappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import { AT_CWD } from "../../world.ts"
import { type RustCore } from "../../core.ts"
import { G, LANES } from "../../../../kernel/tables/layout.ts"
import { InodeField, PAGE_WORDS } from "../../../../kernel/tables/store.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { OTHER } from "../../workers.ts"
import { LET_GO, type Start } from "./dying.ts"
import { NEVER_MS, PAGE, PartState, PIECE, Scene, STORE_PAGE, until } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const PATH = "/open/mapped"
const LONG = 6 * PAGE
let scene: Scene
afterEach(() => scene?.end())

const storageOf = ({ core, program }: Scene) => mappedStorage(core, program)
const rowsOf = ({ world }: Scene) => new PartRows(world.kernel.memory, world.at)

function opened(size = PAGE, path = PATH): number {
  const fd = scene.open(path)
  scene.resize(fd, size)
  return fd
}
/** A keeper of the program's Worker that gives others a turn between two stretches. */
function keeperOf({ core: own, program }: Scene, core = own) {
  const owner = { core: () => core, rows: rowsOf(scene), homes: program, needs: askDisk }
  return new PartKeeper({ ...owner, isDisk: false, givesTurns: true })
}

inRust("the last bytes go to the file at once, and a second sweep finds nothing", async () => {
  scene = new Scene()
  const fd = opened()
  const mapping = await scene.map(fd)
  scene.write(mapping.part, PIECE + 7, 41)
  const storage = storageOf(scene)
  storage.sweep()
  expect(scene.state(mapping.part)).toBe(PartState.Full)
  expect(scene.isDirty(mapping.part)).toBe(true)
  scene.unmap(mapping)
  storage.sweep()
  expect(scene.state(mapping.part)).toBe(PartState.Leaving)
  storage.sweep()
  await scene.isBack()
  storage.sweep()
  expect(scene.read(fd, PIECE + 7)).toBe(41)
  expect(scene.read(fd, 7)).toBe(0)
})

inRust("bytes that come after the save began stay for the next one", async () => {
  scene = new Scene()
  const fd = opened(LONG)
  const mapping = await scene.map(fd, LONG)
  const { part } = mapping
  for (let at = 0; at < LONG; at += PIECE) scene.write(part, at, 1)
  const steps = keeperOf(scene).save(part)
  expect(steps.next().value).toEqual({ turn: true })
  scene.write(part, 5, 9)
  const driver = { request: (id: number) => scene.program.request(id), isOver: () => false }
  expect(await drive(steps, driver)).toBe(0)
  expect(scene.isDirty(part)).toBe(true)
  scene.unmap(mapping)
  storageOf(scene).sweep()
  await scene.isBack()
  expect(scene.read(fd, 5)).toBe(9)
  expect(scene.read(fd, LONG - PIECE)).toBe(1)
})

inRust("a holder that lets go between two looks costs a save nothing", async () => {
  scene = new Scene()
  const fd = opened(LONG)
  const mapping = await scene.map(fd, LONG)
  const { part } = mapping
  for (let at = 0; at < LONG; at += PIECE) scene.write(part, at, 1)
  const { kernel } = scene.core
  const take = kernel.mapping_busy as (...args: number[]) => number
  let isGone = false
  const mapping_busy = (...args: number[]): number => {
    if (!isGone) return take(...args)
    isGone = false
    return -EAGAIN
  }
  const core: RustCore = Object.create(scene.core, {
    kernel: { value: { ...kernel, mapping_busy } },
  })
  const steps = keeperOf(scene, core).save(part)
  expect(steps.next().value).toEqual({ turn: true })
  scene.write(part, 5, 9)
  isGone = true
  const driver = { request: (id: number) => scene.program.request(id), isOver: () => false }
  expect(await drive(steps, driver)).toBe(0)
  expect(isGone).toBe(false)
  // A pass from the start would have the later byte too.
  expect(scene.isDirty(part)).toBe(true)
  scene.unmap(mapping)
  storageOf(scene).sweep()
  await scene.isBack()
  expect(scene.read(fd, 5)).toBe(9)
})

inRust("two saves of one part at once both end, and neither loses a byte", async () => {
  scene = new Scene()
  const fd = opened(LONG)
  const mapping = await scene.map(fd, LONG)
  for (let at = 0; at < LONG; at += PIECE) scene.write(mapping.part, at, 3)
  const driver = { request: (id: number) => scene.program.request(id), isOver: () => false }
  const keeper = keeperOf(scene)
  const saves = [keeper.save(mapping.part), keeper.save(mapping.part)]
  expect(await Promise.all(saves.map((steps) => drive(steps, driver)))).toEqual([0, 0])
  expect(scene.isDirty(mapping.part)).toBe(false)
  scene.unmap(mapping)
  storageOf(scene).sweep()
  await scene.isBack()
  for (let at = 0; at < LONG; at += PIECE) expect(scene.read(fd, at)).toBe(3)
})

inRust("a file that is mapped again during its last save keeps its part and bytes", async () => {
  scene = new Scene()
  const fd = opened(LONG)
  const first = await scene.map(fd, LONG)
  for (let at = 0; at < LONG; at += PIECE) scene.write(first.part, at, 5)
  scene.unmap(first)
  const steps = keeperOf(scene).retire(first.part)
  expect(steps.next().value).toEqual({ turn: true })
  const second = await scene.map(fd, LONG)
  expect(second.part).toBe(first.part)
  const driver = { request: (id: number) => scene.program.request(id), isOver: () => false }
  expect(await drive(steps, driver)).toBe(0)
  expect(scene.state(second.part)).toBe(PartState.Full)
  scene.write(second.part, 1, 6)
  scene.unmap(second)
  storageOf(scene).sweep()
  await scene.isBack()
  expect(scene.read(fd, 0)).toBe(5)
  expect(scene.read(fd, 1)).toBe(6)
})

// With bytes to save the save waits for the holder, and without any the end of the part does.
for (const { what, value } of [
  { what: "with something to save", value: 8 },
  { what: "with nothing to save", value: 0 },
]) {
  inRust(`a sweep ${what} waits for whoever holds the buffer, but its Worker doesn't`, async () => {
    scene = new Scene()
    const fd = opened()
    const mapping = await scene.map(fd)
    const { part } = mapping
    if (value !== 0) scene.write(part, 3, value)
    const lane = scene.forWorker(LANES)
    expect(await scene.join(lane).request(part)).toBe(0)
    const calls = new MappingCalls(lane)
    scene.unmap(mapping)
    scene.busy(part, Busy.Take, calls, lane.caller(0))
    storageOf(scene).sweep()
    storageOf(scene).sweep()
    expect(scene.state(part)).toBe(PartState.Full)
    scene.busy(part, Busy.Release, calls, lane.caller(0))
    await scene.isBack()
    expect(scene.read(fd, 3)).toBe(value)
  })
}

inRust("a refused part, and one that nobody has delivered, go without a buffer", async () => {
  scene = new Scene({ budget: PAGE })
  const fd = opened(2 * PAGE)
  const refused = scene.begin(fd)
  expect(await scene.program.request(refused.part)).not.toBe(0)
  expect(scene.state(refused.part)).toBe(PartState.Refused)
  scene.rollBack(refused)
  const asked = scene.begin(fd, PAGE, PAGE)
  expect(scene.state(asked.part)).toBe(PartState.Asked)
  scene.rollBack(asked)
  storageOf(scene).sweep()
  await scene.isBack()
  scene.close(fd)
})

inRust("nobody saves the bytes of a file that nobody can open any more", async () => {
  scene = new Scene()
  const fd = opened()
  const mapping = await scene.map(fd)
  scene.write(mapping.part, 1, 4)
  scene.close(fd)
  const { world, core } = scene
  expect(world.by.unlink(world.seat.proc, AT_CWD, PATH)).toBe(0)
  scene.unmap(mapping)
  let saves = 0
  const owner = { core: () => core, rows: rowsOf(scene), homes: scene.program, isDisk: false }
  const needs = (): never => {
    saves++
    throw new Error("saves a file that is gone")
  }
  const steps = new PartKeeper({ ...owner, needs }).retire(mapping.part)
  expect(steps.next()).toEqual({ done: true, value: 0 })
  expect(saves).toBe(0)
  await scene.isBack()
})

inRust("the last thread that waits on a file starts the sweep that it held up", async () => {
  scene = new Scene({ lookMs: NEVER_MS })
  const fd = opened()
  const mapping = await scene.map(fd)
  scene.write(mapping.part, 9, 2)
  scene.sweep.wake()
  const wakeUp = scene.sleepOn(mapping)
  scene.unmap(mapping)
  storageOf(scene).sweep()
  scene.sweep.wake()
  await pause()
  expect(scene.state(mapping.part)).toBe(PartState.Full)
  const seen = scene.world.words[G.OverWake]
  wakeUp()
  expect(scene.world.words[G.OverWake]).not.toBe(seen)
  await scene.isBack()
  expect(scene.read(fd, 9)).toBe(2)
})

inRust("a notification that never arrives leaves nothing behind", async () => {
  scene = new Scene()
  const fd = opened()
  const mapping = await scene.map(fd)
  const { program, core, sweep } = scene
  const silent = {
    get: (id: number) => program.get(id),
    request: (id: number) => program.request(id),
    leaving() {},
  }
  scene.unmap(mapping)
  mappedStorage(core, silent).sweep()
  expect(scene.state(mapping.part)).toBe(PartState.Leaving)
  await pause()
  expect(scene.reserved).toBeGreaterThan(0)
  sweep.wake()
  await scene.isBack()
})

inRust("the page saves and frees what an ended Worker's program had mapped", async () => {
  scene = new Scene()
  const fd = opened()
  const mapping = await scene.map(fd)
  scene.write(mapping.part, 11, 12)
  const { world, kernel, recipients, core } = scene
  const row = world.rowOf(PATH)
  const lane = scene.join(scene.forWorker(LANES))
  expect(await lane.request(mapping.part)).toBe(0)
  recipients.delete(core.worker)
  kernel.condemn(core.worker)
  scene.sweep.wake()
  await pause()
  await kernel.recover(core.worker)
  await kernel.revive(core.worker)
  scene.sweep.wake()
  await until("the part is gone", () => scene.reserved === 0)
  expect(scene.state(mapping.part)).toBe(PartState.None)
  expect(lane.get(mapping.part)).toBeUndefined()
  expect(scene.errors).toEqual([])
  expect(rowsOf(scene).hasAny).toBe(false)
  expect(byteInMemory(row, 11)).toBe(12)
})

/** The program that had the file open is gone, so this looks at the file's page itself. */
function byteInMemory(row: number, at: number): number {
  const { store, at: tables } = scene.world
  const direct = tables.inode + row * InodeField.WORDS + InodeField.DIRECT
  const page = store[direct + Math.floor(at / STORE_PAGE)]!
  const start = store.byteOffset + (tables.page + page * PAGE_WORDS) * store.BYTES_PER_ELEMENT
  return new Uint8Array(store.buffer, start, STORE_PAGE)[at % STORE_PAGE]!
}

type Report = ToPage | { failure: string } | { ready: true }

inRust("an owner that dies after it has let a part go, and before it says so", async () => {
  scene = new Scene()
  const { core, kernel, page, recipients, sweep } = scene
  const fd = opened()
  const mapping = await scene.map(fd)
  const { part } = mapping
  scene.write(part, 21, 22)
  const survivor = scene.join(scene.forWorker(LANES))
  expect(await survivor.request(part)).toBe(0)
  const worker = new Worker(new URL("./dying.ts", import.meta.url))
  const closed = new Promise<void>((resolve) =>
    worker.addEventListener("close", () => resolve(), { once: true }),
  )
  const target = { number: OTHER, worker }
  const ready = Promise.withResolvers<void>()
  const toldPage: ToPage[] = []
  worker.onerror = (event) => ready.reject(new Error(event.message))
  worker.onmessage = ({ data }: MessageEvent<Report>) => {
    if ("failure" in data) return ready.reject(new Error(data.failure))
    if ("ready" in data) return ready.resolve()
    toldPage.push(data)
    page.receive(target, data)
  }
  try {
    recipients.set(OTHER, target)
    const { modules, around } = core
    worker.postMessage({ modules, at: around.at, owner: OTHER, part } satisfies Start)
    await ready.promise
    // Two recipients live on, and the third ends with its bit set.
    scene.unmap(mapping)
    worker.postMessage(LET_GO)
    await until("the part is leaving", () => scene.state(part) === PartState.Leaving)
    recipients.delete(OTHER)
    kernel.condemn(OTHER)
    worker.terminate()
    await closed
    expect(toldPage.some((message) => "leavingPart" in message)).toBe(false)
    expect(survivor.get(part)).toBeDefined()
    expect(scene.reserved).toBeGreaterThan(0)
    await kernel.recover(OTHER)
    await kernel.revive(OTHER)
    // Nobody asks for memory and nobody retires the part once more: only the sweep is left to find it.
    expect(scene.calls.call("mapping_retire", scene.caller, part, false)).toBe(0)
    await pause()
    expect(scene.state(part)).toBe(PartState.Leaving)
    sweep.wake()
    await scene.isBack()
    expect(survivor.get(part)).toBeUndefined()
    expect(scene.program.get(part)).toBeUndefined()
    expect(scene.read(fd, 21)).toBe(22)
  } finally {
    worker.terminate()
  }
})
