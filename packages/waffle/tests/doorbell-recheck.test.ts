import { afterEach, expect, test } from "bun:test"
import { LaneKernel } from "../proc/owner/kernel-lane.js"
import { WakeTick } from "../proc/owner/wake.js"
import { VfsEngine } from "../vfs/engine.js"
import type { AuthorityRequest } from "../vfs/transport/authority-lane.js"
import type { RecheckTimer } from "../vfs/transport/doorbell-recheck.js"
import {
  VfsKernelDispatcher,
  type KernelDispatcherOptions,
} from "../vfs/transport/kernel-dispatcher.js"
import {
  DoorbellState,
  LANE_TOTAL_BYTES,
  WORD_DOORBELL_STATE,
  WORD_OWNER_EPOCH,
  nativeLaneWordWait,
  type LaneWordWait,
} from "../vfs/transport/lane-layout.js"
import { LaneSupervisor } from "../vfs/transport/supervisor.js"

/** Far above every hang cap: the owner's own backstop never hides a lost kernel wake. */
const NO_RECHECK = 60_000
const cleanup: (() => unknown)[] = []

afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

/** A recheck timer that fires only when the test says so. */
function manualTimer() {
  let recheck: (() => void) | undefined
  let starts = 0
  const timer: RecheckTimer = (callback) => {
    expect(recheck).toBeUndefined()
    recheck = callback
    starts++
    return () => {
      recheck = undefined
    }
  }
  return {
    timer,
    fire: () => recheck?.(),
    get running() {
      return recheck !== undefined
    },
    get starts() {
      return starts
    },
  }
}

/**
 * Native waits whose settlement can be lost. As in WebKit, the notify still takes the waiter off
 * the word; only the promise never runs. `deliverLate` settles the lost promises after all.
 */
function losableWaits() {
  const native = nativeLaneWordWait(null)
  const lost: (() => void)[] = []
  let toLose = 0
  const doorbellWait: LaneWordWait = (ctrl, index, value) => {
    const wait = native(ctrl, index, value)
    if (!wait.async || toLose === 0) return wait
    toLose--
    const held = Promise.withResolvers<string>()
    lost.push(() => held.resolve("ok"))
    return { async: true, value: held.promise }
  }
  return {
    doorbellWait,
    loseNext(count: number): void {
      toLose = count
    },
    deliverLate(): void {
      for (const settle of lost.splice(0)) settle()
    },
  }
}

function kernel(options: KernelDispatcherOptions) {
  const supervisor = new LaneSupervisor()
  const dispatcher = new VfsKernelDispatcher(new VfsEngine(), supervisor, options)
  cleanup.push(() => dispatcher.close())
  const served: number[] = []
  const lane = (laneId: number, doorbellPort?: MessagePort) => {
    const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
    const ctrl = new Int32Array(sab)
    Atomics.store(ctrl, WORD_OWNER_EPOCH, supervisor.ownerEpoch)
    const serve = async (request: AuthorityRequest) => {
      if (request.type === "exitProcess") served.push(request.contextKey)
      return []
    }
    dispatcher.attachAuthorityLane(
      supervisor.registerExternalLane(laneId, sab).view,
      serve,
      doorbellPort,
    )
    const owner = (port?: MessagePort) =>
      new LaneKernel(sab, supervisor.ownerEpoch, undefined, new WakeTick(NO_RECHECK), port)
    return { ctrl, owner }
  }
  return { dispatcher, served, lane }
}

/** Every task and message already due has run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 1))
}

/** Waiters on an idle doorbell. Waking them is harmless: the kernel finds nothing and re-arms. */
function waiters(ctrl: Int32Array): number {
  expect(Atomics.load(ctrl, WORD_DOORBELL_STATE)).toBe(DoorbellState.IDLE)
  return Atomics.notify(ctrl, WORD_DOORBELL_STATE)
}

test("a request whose wake is lost finishes at the recheck, and the next needs no recheck", async () => {
  const timer = manualTimer()
  const waits = losableWaits()
  const env = kernel({ doorbellRecheck: timer.timer, doorbellWait: waits.doorbellWait })
  waits.loseNext(1)
  const owner = env.lane(1).owner()

  const first = owner.exitProcess(10)
  await settle()
  expect(env.served).toEqual([])
  timer.fire()
  await first
  expect(env.served).toEqual([10])

  await owner.exitProcess(11)
  expect(env.served).toEqual([10, 11])
})

test("two wakes lost in a row on one lane both finish, and the next needs no recheck", async () => {
  const timer = manualTimer()
  const waits = losableWaits()
  const env = kernel({ doorbellRecheck: timer.timer, doorbellWait: waits.doorbellWait })
  waits.loseNext(2)
  const owner = env.lane(1).owner()

  for (const contextKey of [10, 11]) {
    const request = owner.exitProcess(contextKey)
    await settle()
    expect(env.served).not.toContain(contextKey)
    timer.fire()
    await request
  }
  await owner.exitProcess(12)
  expect(env.served).toEqual([10, 11, 12])
})

test("one recheck recovers every lane that lost its wake", async () => {
  const timer = manualTimer()
  const waits = losableWaits()
  const env = kernel({ doorbellRecheck: timer.timer, doorbellWait: waits.doorbellWait })
  waits.loseNext(3)
  const owners = [1, 2, 3].map((laneId) => env.lane(laneId).owner())
  expect(timer.starts).toBe(1)

  const requests = owners.map((owner, index) => owner.exitProcess(20 + index))
  await settle()
  expect(env.served).toEqual([])
  timer.fire()
  await Promise.all(requests)
  expect(env.served).toEqual([20, 21, 22])

  await Promise.all(owners.map((owner, index) => owner.exitProcess(30 + index)))
  expect(env.served).toEqual([20, 21, 22, 30, 31, 32])
})

test("a lost wait is replaced even when the port kick served its request", async () => {
  const timer = manualTimer()
  const waits = losableWaits()
  const env = kernel({ doorbellRecheck: timer.timer, doorbellWait: waits.doorbellWait })
  const channel = new MessageChannel()
  cleanup.push(() => channel.port2.close())
  waits.loseNext(1)
  const lane = env.lane(1, channel.port1)

  await lane.owner(channel.port2).exitProcess(10)
  await settle()
  expect(waiters(lane.ctrl)).toBe(0)
  timer.fire()
  expect(waiters(lane.ctrl)).toBe(1)
})

test("rechecks leave one waiter on an idle doorbell, and a late wake adds none", async () => {
  const timer = manualTimer()
  const waits = losableWaits()
  const env = kernel({ doorbellRecheck: timer.timer, doorbellWait: waits.doorbellWait })
  waits.loseNext(2)
  const lane = env.lane(1)
  for (let round = 0; round < 5; round++) {
    timer.fire()
    await settle()
  }
  waits.deliverLate()
  await settle()
  expect(waiters(lane.ctrl)).toBe(1)
})

test("the recheck runs from the first attach to the last detach, and again after a new attach", () => {
  const timer = manualTimer()
  const env = kernel({ doorbellRecheck: timer.timer })
  expect(timer.running).toBe(false)
  env.lane(1)
  env.lane(2)
  expect(timer.running).toBe(true)
  env.dispatcher.detachLane(1)
  expect(timer.running).toBe(true)
  env.dispatcher.detachLane(2)
  expect(timer.running).toBe(false)
  env.lane(3)
  expect(timer.running).toBe(true)
  expect(timer.starts).toBe(2)
})

test("closing the kernel stops the recheck for good", async () => {
  const timer = manualTimer()
  const env = kernel({ doorbellRecheck: timer.timer })
  env.lane(1)
  env.lane(2)
  await env.dispatcher.close()
  await settle()
  expect(timer.running).toBe(false)
  expect(timer.starts).toBe(1)
})

test("the default timer recovers a lost wake", async () => {
  const waits = losableWaits()
  const env = kernel({ doorbellWait: waits.doorbellWait })
  waits.loseNext(1)
  await env.lane(1).owner().exitProcess(10)
  expect(env.served).toEqual([10])
})
