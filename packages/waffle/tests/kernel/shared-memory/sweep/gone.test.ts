/**
 * Between two steps of a sweep or a save another Worker can let the part go, and its number can belong to a part of another file then.
 * Nothing of that is a failure, and nothing of the first part counts for the second one.
 */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { EINVAL, EIO, ENOSPC } from "../../../../core/control/errno.ts"
import { PartRows } from "../../../../kernel/tables/part-rows.ts"
import { LANES } from "../../../../kernel/tables/layout.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { DiskSweep } from "../../../../kernel/shared-memory/sweep/disk.ts"
import {
  type Homes,
  type Owner,
  PartKeeper,
} from "../../../../kernel/shared-memory/sweep/keeper.ts"
import { askDisk } from "../../../../kernel/shared-memory/sweep/needs.ts"
import { drive, pause } from "../../../../kernel/shared-memory/sweep/steps.ts"
import { mappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { unlink } from "../../core/programs.ts"
import { chooseForFile } from "../../scene.ts"
import {
  type ChangeCalls,
  type Mapping,
  NEVER_MS,
  PAGE,
  PartState,
  PIECE,
  Scene,
  until,
  withCalls,
} from "./fixture.ts"
import { OTHER, PATH, Stored } from "./stored.ts"

await chooseForFile(afterAll)
/** Longer than the page rests before it looks at a holder again. */
const NEXT_LOOK_MS = 100
const [VALUE, NEXT_VALUE] = [41, 42]
const AT = 7
/** Only the disk knows where this belongs once the file's pages have left memory. */
const COLD_AT = 2 * PIECE
const LOOKS_MOST = 100
/** A keeper asks so often for the buffer of one part. */
const REQUESTS_FOR_ONE = 3
/** The page asks to let a part go: once without Busy, once with it, and the third time after the last try to save. */
const AFTER_THE_RESCUE = 3
let scene: Scene
afterEach(() => scene?.end())

interface Written {
  readonly fd: number
  readonly mapping: Mapping
  readonly part: number
}
function opened(path: string): number {
  const fd = scene.open(path)
  scene.resize(fd, PAGE)
  return fd
}
async function mapped(fd: number, value: number, at = AT): Promise<Written> {
  const mapping = await scene.map(fd)
  scene.write(mapping.part, at, value)
  return { fd, mapping, part: mapping.part }
}
const written = (path: string, value = VALUE): Promise<Written> => mapped(opened(path), value)
const programSweeps = (): void => mappedStorage(scene.core, scene.program).sweep()
/** Nobody can open the file any more once it has no name, so its bytes need no save. */
function letGoUnsaved({ fd, part }: Written): void {
  scene.close(fd)
  programSweeps()
  expect(scene.state(part)).toBe(PartState.Leaving)
}
/** A part of another file gets the number of one that is leaving. */
async function takesNumber({ part }: Written, fd: number): Promise<Written> {
  await until("the number is free", () => scene.state(part) === PartState.None)
  const next = await mapped(fd, NEXT_VALUE)
  expect(next.part).toBe(part)
  return next
}
function keeperOf(core = scene.core, more: Partial<Owner<bigint>> = {}): PartKeeper<bigint> {
  const rows = new PartRows(scene.world.kernel.memory, scene.world.at)
  const homes: Homes = scene.program
  return new PartKeeper({ core: () => core, rows, homes, needs: askDisk, isDisk: false, ...more })
}

test("the program lets a part go while the page waits for its holder", async () => {
  scene = new Scene({ lookMs: NEVER_MS })
  const file = await written(PATH)
  scene.unmap(file.mapping)
  scene.busy(file.part, Busy.Take)
  scene.sweep.wake()
  scene.busy(file.part, Busy.Release)
  programSweeps()
  expect(scene.state(file.part)).toBe(PartState.Leaving)
  await scene.isFree()
  await pause(NEXT_LOOK_MS)
  await scene.isBack()
  expect(scene.read(file.fd, AT)).toBe(VALUE)
})

test("a part goes while the page waits for another one", async () => {
  scene = new Scene({ lookMs: NEVER_MS })
  const [first, second] = [await written(PATH), await written(OTHER, NEXT_VALUE)]
  scene.unmap(first.mapping)
  scene.unmap(second.mapping)
  scene.busy(first.part, Busy.Take)
  scene.sweep.wake()
  programSweeps()
  await until("the second one is free", () => scene.state(second.part) === PartState.None)
  scene.busy(first.part, Busy.Release)
  await scene.isFree()
  await pause(NEXT_LOOK_MS)
  await scene.isBack()
  expect([first, second].map(({ fd }) => scene.read(fd, AT))).toEqual([VALUE, NEXT_VALUE])
})

test("a number that is taken again as the page hears that its part has gone", async () => {
  let onGone = (): void => {}
  const calls: ChangeCalls = ({ mapping_retire }) => ({
    mapping_retire: (...args) => {
      const answer = mapping_retire(...args)
      if (answer === -EINVAL) onGone()
      return answer
    },
  })
  scene = new Scene({ lookMs: NEVER_MS, calls })
  const file = await written(PATH)
  const other = opened(OTHER)
  let next: Mapping | undefined
  onGone = () => void (next ??= scene.begin(other))
  scene.unmap(file.mapping)
  scene.busy(file.part, Busy.Take)
  scene.sweep.wake()
  scene.busy(file.part, Busy.Release)
  programSweeps()
  await until("another file has the number", () => next !== undefined)
  expect(next!.part).toBe(file.part)
  await pause(NEXT_LOOK_MS)
  expect(scene.errors).toEqual([])
  expect(scene.state(file.part)).toBe(PartState.Asked)
  scene.rollBack(next!)
  programSweeps()
  await scene.isBack()
})

// The kernel has the numbers of WASI, and the page tells those of Linux.
for (const { call, errno, told } of [
  { call: "mapping_retire", errno: EINVAL, told: Errno.EINVAL },
  { call: "mapping_pages", errno: EINVAL, told: Errno.EINVAL },
  { call: "mapping_pages", errno: ENOSPC, told: Errno.ENOSPC },
  { call: "mapping_pages", errno: EIO, told: Errno.EIO },
] as const) {
  test(`the page tells of ${told} from ${call} for a part that is still there`, async () => {
    scene = new Scene({ lookMs: NEVER_MS, calls: () => ({ [call]: () => -errno }) })
    const file = await written(PATH)
    scene.unmap(file.mapping)
    scene.sweep.wake()
    await until("the page has told it", () => scene.errors.length > 0)
    expect(scene.errors).toEqual([expect.any(VfsErrnoError)])
    expect(scene.errors[0]).toMatchObject({
      errno: told,
      message: expect.stringContaining(`could not save mapped part ${file.part}: `),
    })
    expect(scene.state(file.part)).toBe(PartState.Full)
    programSweeps()
    await scene.isFree()
    expect(scene.read(file.fd, AT)).toBe(VALUE)
  })
}

test("a file doesn't wait because the one that had its number before has failed", async () => {
  let isBroken = true
  const calls: ChangeCalls = ({ mapping_pages }) => ({
    mapping_pages: (...args) => (isBroken ? -EIO : mapping_pages(...args)),
  })
  scene = new Scene({ lookMs: NEVER_MS, calls })
  const file = await written(PATH)
  const other = opened(OTHER)
  scene.unmap(file.mapping)
  scene.sweep.wake()
  await until("the page has told it", () => scene.errors.length > 0)
  isBroken = false
  programSweeps()
  const next = await takesNumber(file, other)
  const now = performance.now()
  const clock = spyOn(performance, "now").mockImplementation(() => now)
  try {
    scene.unmap(next.mapping)
    scene.sweep.wake()
    for (let i = 0; scene.state(next.part) === PartState.Full && i < LOOKS_MOST; i++) await pause()
    expect(scene.state(next.part)).not.toBe(PartState.Full)
  } finally {
    clock.mockRestore()
  }
  await scene.isFree()
  expect(scene.errors).toHaveLength(1)
  expect(scene.read(other, AT)).toBe(NEXT_VALUE)
})

test("what a save hears for a part that has gone is no failure of the next one", async () => {
  const stored = new Stored()
  scene = stored.scene
  const file = await mapped(await stored.cold(PAGE), VALUE, COLD_AT)
  stored.evict()
  const other = opened(OTHER)
  let refusals = 0
  const needs: Owner<bigint>["needs"] = () => ({
    capture: () => 0n,
    *bring() {
      refusals++
      yield { settles: pause() }
      return -EIO
    },
  })
  const steps = keeperOf(scene.core, { needs }).save(file.part)
  expect(steps.next().value).toHaveProperty("settles")
  expect(unlink(stored.volume.h, PATH)).toBe(0)
  scene.unmap(file.mapping)
  letGoUnsaved(file)
  const next = await takesNumber(file, other)
  const driver = { request: (id: number) => scene.program.request(id), isOver: () => false }
  expect(await drive(steps, driver)).toBe(0)
  expect(refusals).toBe(1)
  expect(scene.isDirty(next.part)).toBe(false)
  scene.unmap(next.mapping)
  programSweeps()
  await scene.isBack()
  expect(scene.read(other, AT)).toBe(NEXT_VALUE)
})

test("a buffer that never came for a part that has gone is no failure of the next one", async () => {
  scene = new Scene()
  const file = await written(PATH)
  const other = opened(OTHER)
  scene.unmap(file.mapping)
  let requests = 0
  let next: Written | undefined
  const homes: Homes = {
    get: (part) => (requests > REQUESTS_FOR_ONE ? scene.program.get(part) : undefined),
    async request(part) {
      requests++
      if (requests > 1) return scene.program.request(part)
      programSweeps()
      next = await takesNumber(file, other)
      return 0
    },
    leaving: (part) => scene.program.leaving(part),
  }
  const steps = keeperOf(scene.core, { homes }).save(file.part)
  expect(await drive(steps, { request: homes.request, isOver: () => false })).toBe(0)
  expect(requests).toBeGreaterThan(REQUESTS_FOR_ONE)
  expect(scene.isDirty(next!.part)).toBe(false)
  scene.unmap(next!.mapping)
  programSweeps()
  await scene.isBack()
  expect(scene.read(other, AT)).toBe(NEXT_VALUE)
})

test("what a lost disk has taken from one file is given up for no other", async () => {
  const stored = new Stored()
  scene = stored.scene
  const file = await mapped(await stored.cold(PAGE), VALUE, COLD_AT)
  stored.evict()
  expect(unlink(stored.volume.h, PATH)).toBe(0)
  const other = opened(OTHER)
  scene.unmap(file.mapping)
  stored.lose()
  let retires = 0
  // The page has given the file's pages up, and before it can let the part go somebody holds that.
  const calls: ChangeCalls = ({ mapping_retire }) => ({
    mapping_retire: (...args) => {
      if (++retires === AFTER_THE_RESCUE) scene.busy(file.part, Busy.Take)
      return mapping_retire(...args)
    },
  })
  const lost: number[] = []
  const onLost = (_part: number, pages: number): void => void lost.push(pages)
  const page = withCalls(scene.agent, calls)
  const steps = keeperOf(page, { homes: scene.page, onLost }).retire(file.part)
  expect(steps.next().value).toHaveProperty("holder")
  scene.busy(file.part, Busy.Release)
  letGoUnsaved(file)
  const next = await takesNumber(file, other)
  scene.unmap(next.mapping)
  const driver = { request: (id: number) => scene.page.request(id), isOver: () => false }
  expect(await drive(steps, driver)).toBe(0)
  expect(lost).toEqual([])
  await scene.isBack()
  expect(scene.read(other, AT)).toBe(NEXT_VALUE)
})

test("the disk tells of no failure when a part goes while a page of it is loaded", async () => {
  let onLoad = (): void => {}
  let isBroken = false
  let loads = 0
  const stored = new Stored({
    loader: (own) => ({
      ...own,
      load(...args) {
        if (!isBroken) return own.load(...args)
        loads++
        onLoad()
        return -EIO
      },
    }),
  })
  scene = stored.scene
  const file = await mapped(await stored.cold(PAGE), VALUE, COLD_AT)
  stored.evict()
  scene.unmap(file.mapping)
  isBroken = true
  onLoad = () => {
    expect(unlink(stored.volume.h, PATH)).toBe(0)
    letGoUnsaved(file)
  }
  await stored.sweep.sweep(Infinity)
  expect(loads).toBe(1)
  await scene.isBack()
  expect(stored.failures).toEqual([])
})

test("the disk tells of no failure when a part goes while it waits for the buffer", async () => {
  const stored = new Stored()
  scene = stored.scene
  const file = await mapped(await stored.cold(PAGE), VALUE)
  expect(await stored.commit()).toBe(0)
  scene.unmap(file.mapping)
  // A Worker that has never got the buffer.
  const homes: Homes = {
    get: () => undefined,
    request: async () => {
      programSweeps()
      return 0
    },
    leaving() {},
  }
  const told: unknown[] = []
  const failed = (error: unknown): void => void told.push(error)
  await new DiskSweep(scene.forWorker(LANES), stored.loader, homes, failed).sweep(Infinity)
  expect(told).toEqual([])
  await scene.isBack()
})

test("the disk's save of a file is due although the one with its number before has failed", async () => {
  let isBroken = false
  const stored = new Stored({
    loader: (own) => ({ ...own, load: (...args) => (isBroken ? -EIO : own.load(...args)) }),
  })
  scene = stored.scene
  const file = await mapped(await stored.cold(PAGE), VALUE, COLD_AT)
  stored.evict()
  const other = opened(OTHER)
  isBroken = true
  expect(await stored.sweep.save(stored.want)).toEqual({ want: stored.want, errno: EIO })
  expect([stored.sweep.isDirty, stored.sweep.isDue]).toEqual([true, false])
  isBroken = false
  expect(unlink(stored.volume.h, PATH)).toBe(0)
  scene.unmap(file.mapping)
  letGoUnsaved(file)
  const next = await takesNumber(file, other)
  expect([stored.sweep.isDirty, stored.sweep.isDue]).toEqual([true, true])
  scene.unmap(next.mapping)
  expect(stored.sweep.hasUnmapped).toBe(true)
  await stored.sweep.sweep(Infinity)
  await scene.isBack()
  expect(stored.failures).toHaveLength(1)
  expect(scene.read(other, AT)).toBe(NEXT_VALUE)
})

test("msync waits for the disk although another thread has unmapped the file", async () => {
  const stored = new Stored()
  scene = stored.scene
  const file = await mapped(await stored.cold(PAGE), VALUE, COLD_AT)
  stored.evict()
  const steps = mappedStorage(scene.core, scene.program).save(scene.caller, file.part)
  expect(steps.next().value).toHaveProperty("settles")
  scene.unmap(file.mapping)
  await stored.sweep.sweep(Infinity)
  await scene.isFree()
  let state = steps.next()
  while (!state.done && "settles" in state.value) {
    stored.disk.serveLoads()
    await state.value.settles
    state = steps.next()
  }
  expect(state).toEqual({ done: false, value: { seen: expect.any(Number) } })
  expect(await stored.commit()).toBe(0)
  expect(steps.next()).toEqual({ done: true, value: 0 })
  expect(stored.saved(COLD_AT)).toBe(VALUE)
})
