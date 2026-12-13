import { expect, test } from "bun:test"
import {
  AttachmentName,
  AttachmentStep,
  DetachWitness,
  ThreadAttachmentEpoch,
  waitAttachment,
} from "../browser/process-broker/threads/attachments.js"
import { MAIN_THREAD } from "../browser/process-broker/threads/main-revocation.js"
import {
  PARK_LANE_BYTES,
  WaitCell,
  WAIT32_BYTES,
  WAIT64_BYTES,
  parkLaneWaitCells,
} from "../core/control/park-lane.js"
import { PAGE_BYTES } from "../memory/reservations.js"

/** Each turn is a completed notification. Release exactly the selected callback. */
function fixture() {
  const turns: (() => void)[] = []
  const errors: unknown[] = []
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
  const lane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const cells = parkLaneWaitCells(lane)
  const hooks = { beforeLookup() {}, lookups: 0 }
  const provider = waitAttachment(
    lane,
    () => {
      hooks.lookups++
      hooks.beforeLookup()
      return memory.buffer
    },
    (error) => errors.push(error),
    () => new Promise<void>((resolve) => turns.push(resolve)),
  )
  const epoch = new ThreadAttachmentEpoch(1, [provider], (error) => errors.push(error))
  epoch.attach(MAIN_THREAD)
  const publish = (generation: number, address = 0, width: number = WAIT32_BYTES) => {
    Atomics.store(cells, WaitCell.Generation, 0)
    Atomics.store(cells, WaitCell.Address, address)
    Atomics.store(cells, WaitCell.Width, width)
    Atomics.store(cells, WaitCell.Generation, generation)
  }
  const advance = async () => {
    const next = turns.shift()
    if (!next) throw new Error("no notification queued")
    next()
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return { provider, memory, turns, hooks, epoch, errors, publish, advance }
}

test("capture precedes backing lookup and turnover during lookup never retargets a signal or revoke", async () => {
  for (const revoke of [false, true]) {
    const f = fixture()
    f.publish(1)
    f.hooks.beforeLookup = () => {
      f.memory.grow(1)
      f.publish(2, PAGE_BYTES, WAIT64_BYTES)
    }
    if (revoke) await f.epoch.revoke(MAIN_THREAD)
    else f.provider.wakeSignal()
    expect(f.hooks.lookups).toBe(1)
    expect(f.turns).toHaveLength(0)
    f.hooks.beforeLookup = () => {}
    f.provider.wakeSignal()
    expect(f.turns).toHaveLength(revoke ? 0 : 1)
    f.epoch.detach(MAIN_THREAD, DetachWitness.STOPPED)
    if (!revoke) await f.advance()
    expect(f.errors).toEqual([])
  }
})

test("a queued signal cannot clear its replacement, change width, or follow a successor", async () => {
  const f = fixture()
  f.provider.wakeSignal()
  expect(f.hooks.lookups).toBe(0)
  f.publish(1)
  f.provider.wakeSignal()
  f.provider.wakeSignal()
  expect(f.hooks.lookups).toBe(1)
  f.publish(2, WAIT64_BYTES, WAIT64_BYTES)
  f.provider.wakeSignal()
  expect(f.turns).toHaveLength(2)
  await f.advance()
  f.provider.wakeSignal()
  expect(f.turns).toHaveLength(1)
  await f.advance()
  expect(f.turns).toHaveLength(1)
  // Even a reused generation cannot redirect the waiter to another tuple.
  f.publish(2, WAIT64_BYTES, WAIT32_BYTES)
  await f.advance()
  expect(f.turns).toHaveLength(0)
  f.provider.wakeSignal()
  f.epoch.detach(MAIN_THREAD, DetachWitness.STOPPED)
  const successor = fixture()
  successor.publish(2, WAIT64_BYTES, WAIT32_BYTES)
  f.hooks.beforeLookup = () => {
    throw new Error("predecessor looked up the successor")
  }
  f.provider.wakeSignal()
  await f.advance()
  expect(f.turns).toHaveLength(0)
  expect(successor.hooks.lookups).toBe(0)
  successor.epoch.detach(MAIN_THREAD, DetachWitness.STOPPED)
  expect(f.errors).toEqual([])
})

test("revocation supersedes the signal without joining the loop, unproven detach cancels both and keeps debt", async () => {
  const f = fixture()
  f.publish(1)
  f.provider.wakeSignal()
  await f.epoch.revoke(MAIN_THREAD)
  f.provider.wakeSignal()
  expect(f.turns).toHaveLength(2)
  await f.advance()
  expect(f.turns).toHaveLength(1)
  await f.advance()
  expect(f.turns).toHaveLength(1)
  f.epoch.detach(MAIN_THREAD, DetachWitness.UNPROVEN)
  f.epoch.retire()
  await f.advance()
  expect(f.turns).toHaveLength(0)
  expect(f.errors).toEqual([])
  expect(f.epoch.step(AttachmentName.WAIT, MAIN_THREAD.tid)).toBe(AttachmentStep.UNPROVEN)
})
