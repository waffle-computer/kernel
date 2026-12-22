import { afterEach, expect, test } from "bun:test"
import { Errno } from "../vfs/errno.js"
import { slotTableByteLength } from "../vfs/kernel/slot-table.js"
import { eventNotifyBytes } from "../vfs/transport/lane-layout.js"
import { VfsSleepLanes } from "../vfs/worker/host/sleep-lanes.js"
import type { WakeLaneRequest } from "../vfs/worker/protocol.js"
import { createKernelEnv, makeLaneSab } from "./helpers/authority-kernel-env.js"
const contextKey = 20
const caller = { contextKey, uid: 0, gid: 0, umask: 0o022 }
const range = { style: "posix", type: "exclusive", start: 0n, length: 32n } as const
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

function request(expectedIncarnation: bigint, wakeEpoch: number): WakeLaneRequest {
  const channel = new MessageChannel()
  cleanups.push(() => {
    channel.port1.close()
    channel.port2.close()
  })
  return {
    contextKey,
    expectedIncarnation,
    wakeEpoch,
    laneId: 100 + wakeEpoch,
    generation: 1,
    sab: makeLaneSab(1),
    doorbellPort: channel.port1,
    slotTable: new SharedArrayBuffer(slotTableByteLength(64)),
  }
}

/** A detached context that owns both lock kinds, with room for one event slot beside its peer's. */
async function sleeping() {
  const env = await createKernelEnv()
  cleanups.push(env.dispose)
  const { dispatcher, supervisor, processTable } = env
  dispatcher.setEventNotify(new SharedArrayBuffer(eventNotifyBytes(2)))
  const guest = env.attachGuest(caller)
  const peer = env.attachGuest({ ...caller, contextKey: 21 })
  const proc = processTable.requireProcess(contextKey)
  const lanes = new VfsSleepLanes(dispatcher, supervisor)
  const fd = await guest.client.open("/data", { access: "readwrite", create: true })
  await guest.client.flock(fd, "exclusive")
  await guest.client.fcntlLock(fd, range)
  const other = await peer.client.open("/data", { access: "readwrite" })
  const incarnation = await lanes.detach(contextKey, guest.laneId)
  async function locked() {
    expect((await peer.client.fcntlGetLock(other, range))?.pid).toBe(contextKey)
    await expect(peer.client.flock(other, "exclusive", true)).rejects.toMatchObject({
      errno: Errno.EAGAIN,
    })
  }
  return { env, lanes, proc, incarnation, locked }
}

test("a fault after the event slot is taken returns the slot, lane and table to the next attempt", async () => {
  const { env, lanes, proc, incarnation, locked } = await sleeping()
  const { processTable } = env
  const register = processTable.registerThreadCancel.bind(processTable)
  let faults = 0
  // Activation takes the event slot first and registers cancellation last.
  processTable.registerThreadCancel = () => {
    faults++
    throw new Error("cancellation registration failed")
  }
  const first = request(incarnation, 1)
  await expect(lanes.attach(first)).rejects.toThrow("cancellation registration failed")
  processTable.registerThreadCancel = register
  expect(faults).toBe(1)
  expect(env.supervisor.hasLane(first.laneId)).toBe(false)
  expect(env.dispatcher.eventNotifySlotOf(first.laneId)).toBeUndefined()
  expect(proc.fds.slotTable).toBeUndefined()
  expect(proc.threadCancels.size).toBe(0)
  await locked()
  // The table has two slots and the peer keeps one, so a leaked slot would refuse this attempt.
  const retry = request(incarnation, 2)
  expect(await lanes.attach(retry)).toEqual({ eventNotifySlot: 0 })
  await locked()
  await lanes.rollback(retry)
})

test("an attach of sleep A that arrives during B's pending attach neither joins nor cancels B", async () => {
  const { env, lanes, proc, incarnation, locked } = await sleeping()
  const a = request(incarnation, 1)
  const b = request(incarnation, 2)
  const pending = lanes.attach(b)
  expect(proc.fds.slotTable?.sab).toBe(b.slotTable)
  await expect(lanes.attach(a)).rejects.toMatchObject({ errno: Errno.EBUSY })
  await lanes.rollback(a)
  expect(await pending).toEqual({ eventNotifySlot: 0 })
  expect(proc.fds.slotTable?.sab).toBe(b.slotTable)
  expect(env.supervisor.hasLane(a.laneId)).toBe(false)
  expect(env.supervisor.hasLane(b.laneId)).toBe(true)
  await locked()
  // A's cancellation is remembered below B's epoch: only a later epoch may attach.
  await lanes.rollback(b)
  await expect(lanes.attach(request(incarnation, 1))).rejects.toMatchObject({
    errno: Errno.ECANCELED,
  })
  const c = request(incarnation, 3)
  await lanes.attach(c)
  await locked()
  await lanes.rollback(c)
})
