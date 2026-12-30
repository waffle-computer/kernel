import { expect, test } from "bun:test"
import type { Actor } from "../actor.ts"
import type { World } from "../world.ts"
import { simulate, testProgram } from "./simulate.ts"
import type * as waitsProgram from "./programs/waits.ts"

type WaitsProgram = typeof waitsProgram
const program = await testProgram<WaitsProgram>("waits")

/** A waiter whose view starts at byte 8 of memory the waker sees from byte 0. */
async function shareWords(world: World) {
  const buffer = new SharedArrayBuffer(16)
  const waker = world.spawn("waker", program)
  const waiter = await spawnWaiter(world, "waiter", waker, buffer)
  return { waker, waiter, buffer, whole: new Int32Array(buffer) }
}

async function spawnWaiter(
  world: World,
  id: string,
  waker: Actor<WaitsProgram>,
  buffer: SharedArrayBuffer,
): Promise<Actor<WaitsProgram>> {
  const waiter = world.spawn(id, program)
  const [near, far] = world.channels.connect(waker, waiter)
  await world.call(waiter, "receive", (exports) =>
    exports.receiveWords(far as unknown as MessagePort),
  )
  await world.call(waker, "send", (exports) =>
    exports.sendWords(near as unknown as MessagePort, new Int32Array(buffer, 8)),
  )
  await new Promise<void>((resolve) => {
    world.schedule("arrive", 1_000, resolve)
  })
  return waiter
}

test("notifications without waiters leave no buffers in the wait table", async () => {
  await simulate(async (world) => {
    const waker = world.spawn("waker", program)
    await world.call(waker, "remount", (exports) => {
      for (let i = 0; i < 32; i++) {
        const words = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
        expect(exports.storeAndNotify(words, 0, i)).toBe(0)
      }
    })
    expect(world.waiters.trackedBuffers).toBe(0)
  })
})

test("shared memory keeps its identity, and aliased views meet at the same byte", async () => {
  await simulate(async (world) => {
    const { waker, waiter, buffer, whole } = await shareWords(world)
    expect(waiter.program.hasWords(buffer)).toBe(true)
    const waiting = world.call(waiter, "wait", (exports) => exports.wait(1, 0))
    // Word 1 of the waiter's view is word 3 of the waker's.
    const missed = await world.call(waker, "miss", (exports) => exports.storeAndNotify(whole, 1, 5))
    const woken = await world.call(waker, "wake", (exports) => exports.storeAndNotify(whole, 3, 7))
    expect([missed, woken]).toEqual([0, 1])
    expect((await waiting).result).toBe("ok")
    expect(Atomics.load(whole, 3)).toBe(7)
  })
})

test("a wait answers at once when it need not wait", async () => {
  await simulate(async (world) => {
    const { waiter } = await shareWords(world)
    const now = (expected: number, timeout?: number) =>
      world.call(waiter, "now", (exports) => exports.waitNow(0, expected, timeout))
    expect(await now(1)).toEqual({ async: false, value: "not-equal" })
    expect(await now(0, 0)).toEqual({ async: false, value: "timed-out" })
    expect(await now(0, -5)).toEqual({ async: false, value: "timed-out" })
    expect(await now(0, 5)).toEqual({ async: true, value: "pending" })
  })
})

test("a wait times out in virtual time, and then takes no notify", async () => {
  await simulate(async (world) => {
    const { waker, waiter, whole } = await shareWords(world)
    const { result, at } = await world.call(waiter, "wait", (exports) => exports.wait(0, 0, 250))
    expect(result).toBe("timed-out")
    expect(at).toBeGreaterThanOrEqual(250)
    expect(await world.call(waker, "wake", (exports) => exports.storeAndNotify(whole, 2, 1))).toBe(
      0,
    )
  })
})

test("a notify cancels the timeout, so a wait settles once", async () => {
  const { lines } = await simulate(async (world) => {
    const { waker, waiter, whole } = await shareWords(world)
    const waiting = world.call(waiter, "wait", (exports) => exports.wait(0, 0, 250))
    await world.call(waker, "wake", (exports) => exports.storeAndNotify(whole, 2, 1))
    expect((await waiting).result).toBe("ok")
    await new Promise<void>((resolve) => {
      world.schedule("outlast", 1_000_000, resolve)
    })
  })
  expect(lines.some((line) => line.includes("wait-timeout"))).toBe(false)
})

test("a dead actor's wait is gone: a notify wakes nobody", async () => {
  await simulate(async (world) => {
    const { waker, waiter, whole } = await shareWords(world)
    const waiting = world.call(waiter, "wait", (exports) => exports.wait(0, 0))
    waiting.catch(() => undefined)
    await world.call(waiter, "armed", () => undefined)
    expect(world.waiters.waiting()).toEqual(["waiter#1 at byte 8"])
    world.kill(waiter)
    expect(world.waiters.waiting()).toEqual([])
    expect(await world.call(waker, "wake", (exports) => exports.storeAndNotify(whole, 2, 1))).toBe(
      0,
    )
  })
})

test("a wait beside a dead actor's still times out, and then takes no notify", async () => {
  await simulate(async (world) => {
    const { waker, waiter, buffer, whole } = await shareWords(world)
    const other = await spawnWaiter(world, "other", waker, buffer)
    world.call(waiter, "wait", (exports) => exports.wait(0, 0)).catch(() => undefined)
    const waiting = world.call(other, "wait", (exports) => exports.wait(0, 0, 250))
    await world.call(other, "armed", () => undefined)
    world.kill(waiter)
    expect((await waiting).result).toBe("timed-out")
    expect(world.waiters.waiting()).toEqual([])
    expect(await world.call(waker, "wake", (exports) => exports.storeAndNotify(whole, 2, 1))).toBe(
      0,
    )
  })
})

test("a blocking wait is refused", async () => {
  let failure: unknown
  await simulate(async (world) => {
    const { waker, whole } = await shareWords(world)
    await world
      .call(waker, "block", (exports) => exports.block(whole))
      .catch((error: unknown) => (failure = error))
  })
  expect(String(failure)).toContain("Atomics.wait would block every simulated actor")
})

test("a wait counts for its actor until it is over", async () => {
  await simulate(async (world) => {
    const { waker, waiter, whole } = await shareWords(world)
    const waitersOf = (actor: Actor) => world.resources(actor).waiters
    const waiting = world.call(waiter, "wait", (exports) => exports.wait(0, 0))
    await world.call(waker, "count", () => {
      expect([waitersOf(waiter), waitersOf(waker)]).toEqual([1, 0])
    })
    await world.call(waker, "wake", (exports) => exports.storeAndNotify(whole, 2, 1))
    await waiting
    expect(waitersOf(waiter)).toBe(0)
  })
})
