/** The system is over while a delivery or a retirement is under way. Each buffer is settled once, by what the page then knows of the Workers. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { BufferAction, MappingCalls, PartState } from "../../../../kernel/shared-memory/calls.ts"
import type { FromPage } from "../../../../kernel/shared-memory/delivery/mail.ts"
import { type RuntimeReservations, SharedMemoryLedger } from "../../../../memory/reservations.ts"
import { Answer } from "../../core.ts"
import { LANES } from "../../../../kernel/tables/layout.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { Scene, SIZE } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
/** So long nothing happens by itself. */
const QUIET_MS = 20
let restore = (): void => {}
afterEach(() => restore())

/** A scene, and what the ledger hears of each buffer. */
function watchedScene() {
  const released: SharedArrayBuffer[] = []
  const unproven: SharedArrayBuffer[] = []
  const { openRuntime } = SharedMemoryLedger.prototype
  const watch = (runtime: RuntimeReservations): RuntimeReservations => {
    const { release, charge } = runtime
    spyOn(runtime, "release").mockImplementation((label, buffer) => {
      released.push(buffer)
      release(label, buffer)
    })
    spyOn(runtime, "charge").mockImplementation((label, buffer) => {
      const kept = charge(label, buffer)
      if (!kept) return undefined
      const mark = (): void => {
        unproven.push(buffer)
        kept.unproven()
      }
      return { ...kept, unproven: mark }
    })
    return runtime
  }
  const opening = spyOn(SharedMemoryLedger.prototype, "openRuntime").mockImplementation(function (
    this: SharedMemoryLedger,
    platform,
  ) {
    return watch(openRuntime.call(this, platform))
  })
  restore = () => opening.mockRestore()
  const scene = new Scene()
  return { scene, released, unproven }
}
type Watched = ReturnType<typeof watchedScene>
type Settle = (proven: boolean) => void

/** The page has made the buffer, and is just sending it. */
async function inPublish({ scene }: Watched): Promise<Settle> {
  const { promise, resolve } = Promise.withResolvers<Settle>()
  scene.join(LANES, (message) => {
    if ("home" in message) resolve(scene.page.leave())
  })
  void scene.page.request(scene.begin().part)
  return promise
}
/** A Worker has the buffer and part of it has ended, but it hasn't let go yet. Answers how it does. */
async function leavingPart({ scene }: Watched) {
  const a = scene.begin()
  const asked = Promise.withResolvers<FromPage>()
  const worker = scene.join(scene.core.worker, (message, local) => {
    if ("forgetPart" in message) asked.resolve(message)
    else local.receive(message)
  })
  expect(await worker.local.request(a.part)).toBe(0)
  scene.rollback(a)
  scene.page.leaving(a.part)
  const message = await asked.promise
  expect(scene.state(a.part)).toBe(PartState.Leaving)
  return () => worker.local.receive(message)
}
async function inRetire(watched: Watched): Promise<Settle> {
  const drop = await leavingPart(watched)
  const settle = watched.scene.page.leave()
  drop()
  return settle
}
/** The row is free already, and the page hasn't given the buffer back yet. */
async function afterFree(watched: Watched): Promise<Settle> {
  const drop = await leavingPart(watched)
  const { promise, resolve } = Promise.withResolvers<Settle>()
  const { call } = MappingCalls.prototype
  const calls = spyOn(MappingCalls.prototype, "call").mockImplementation(function (
    this: MappingCalls,
    ...args
  ) {
    const answer: number = Reflect.apply(call, this, args)
    const isFreed = args[0] === "mapping_buffer" && args[3] === BufferAction.Free
    if (isFreed && answer === Answer.DONE) resolve(watched.scene.page.leave())
    return answer
  })
  drop()
  const settle = await promise
  calls.mockRestore()
  return settle
}

for (const { when, leave } of [
  { when: "a delivery", leave: inPublish },
  { when: "a retirement that waits for a Worker", leave: inRetire },
  { when: "a retirement whose row is free", leave: afterFree },
])
  for (const proven of [true, false])
    inRust(
      `the end in the middle of ${when} settles the buffer once, proven: ${proven}`,
      async () => {
        const watched = watchedScene()
        const { scene, released, unproven } = watched
        const settle = await leave(watched)
        await Bun.sleep(QUIET_MS)
        // Whatever was under way finds nothing any more.
        expect([released, unproven]).toEqual([[], []])
        expect(scene.ledger.snapshot().reservedBytes).toBe(SIZE)
        settle(proven)
        settle(!proven)
        expect([released.length, unproven.length]).toEqual(proven ? [1, 0] : [0, 1])
        const { reservedBytes, debtBytes } = scene.ledger.snapshot()
        expect([reservedBytes, debtBytes]).toEqual(proven ? [0, 0] : [SIZE, SIZE])
        expect(scene.errors).toEqual([])
      },
    )

inRust("a delivery that still waits for the lock at the end makes no buffer", async () => {
  const { scene, released, unproven } = watchedScene()
  const { mutex } = scene.world.kernel
  const { part } = scene.begin()
  mutex.take()
  const wanted = scene.page.request(part)
  await Promise.resolve()
  const settle = scene.page.leave()
  mutex.drop()
  expect(await wanted).not.toBe(0)
  settle(false)
  expect(scene.page.get(part)).toBeUndefined()
  expect([released, unproven]).toEqual([[], []])
  expect(scene.ledger.snapshot().reservedBytes).toBe(0)
})
