import { afterEach, expect, test } from "bun:test"
import { Errno } from "../vfs/errno.js"
import {
  SharedSlotTableWriter,
  readSharedSlot,
  slotTableByteLength,
  type SharedSlotEntry,
} from "../vfs/kernel/slot-table.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { eventNotifyBytes } from "../vfs/transport/lane-layout.js"
import { VfsSleepLanes } from "../vfs/worker/host/sleep-lanes.js"
import { KernelRequestType, type WakeLaneRequest } from "../vfs/worker/protocol.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { postPageReply } from "../vfs/worker/page-replies.js"
import { createKernelEnv, makeLaneSab } from "./helpers/authority-kernel-env.js"

const contextKey = 20
const caller = { contextKey, uid: 0, gid: 0, umask: 0o022 }
const lock = { style: "posix", type: "exclusive", start: 0n, length: 32n } as const
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

function request(
  expectedIncarnation: bigint,
  wakeEpoch: number,
  laneId = 100 + wakeEpoch,
  channel = new MessageChannel(),
): WakeLaneRequest {
  cleanups.push(() => {
    channel.port1.close()
    channel.port2.close()
  })
  return {
    contextKey,
    expectedIncarnation,
    wakeEpoch,
    laneId,
    generation: 1,
    sab: makeLaneSab(1),
    doorbellPort: channel.port1,
    slotTable: new SharedArrayBuffer(slotTableByteLength(64)),
  }
}

async function sleeping(writer?: (sab: SharedArrayBuffer) => SharedSlotTableWriter) {
  const env = await createKernelEnv()
  cleanups.push(env.dispose)
  const { dispatcher, supervisor, processTable } = env
  dispatcher.setEventNotify(new SharedArrayBuffer(eventNotifyBytes(2)))
  const guest = env.attachGuest(caller)
  const peer = env.attachGuest({ ...caller, contextKey: 21 })
  const proc = processTable.requireProcess(contextKey)
  const sleep = new VfsSleepLanes(dispatcher, supervisor, writer)
  await guest.client.mkdir("/here", 0o755)
  await guest.client.chdir("/here")
  const fd = await guest.client.open("data", { access: "readwrite", create: true })
  const alias = await guest.client.dup(fd)
  const ofd = proc.fds.require(fd).ofd
  await guest.client.flock(fd, "exclusive")
  await guest.client.fcntlLock(fd, lock)
  const other = await peer.client.open("/here/data", { access: "readwrite" })
  const check = async () => {
    expect(processTable.requireProcess(contextKey)).toBe(proc)
    expect(new TextDecoder().decode(await processTable.getcwd(contextKey))).toBe("/here")
    expect(proc.fds.require(fd).ofd).toBe(ofd)
    expect(proc.fds.require(alias).ofd).toBe(ofd)
    expect((await peer.client.fcntlGetLock(other, lock))?.pid).toBe(contextKey)
    await expect(peer.client.flock(other, "exclusive", true)).rejects.toMatchObject({
      errno: Errno.EAGAIN,
    })
  }
  const incarnation = await sleep.detach(contextKey, guest.laneId)
  expect(incarnation).toBe(proc.incarnation)
  expect(proc.fds.slotTable).toBeUndefined()
  expect(supervisor.hasLane(guest.laneId)).toBe(false)
  await check()
  return { env, sleep, proc, incarnation, fd, alias, check }
}

test("cancel A1, wake A2 and sleep again: stale attaches and rollbacks cannot alter B", async () => {
  const { sleep, proc, incarnation, env, fd, alias, check } = await sleeping()
  const a1 = request(incarnation, 1)
  await sleep.rollback(a1)
  await expect(sleep.attach(a1)).rejects.toMatchObject({ errno: Errno.ECANCELED })
  await expect(sleep.attach(request(incarnation + 1n, 2))).rejects.toMatchObject({
    errno: Errno.ESRCH,
  })
  const a2 = request(incarnation, 2)
  await sleep.attach(a2)
  expect(proc.fds.slotTable?.sab).toBe(a2.slotTable)
  expect(await sleep.detach(contextKey, a2.laneId)).toBe(incarnation)
  await expect(sleep.attach(request(incarnation, 2))).rejects.toMatchObject({
    errno: Errno.ECANCELED,
  })
  const b = request(incarnation, 3)
  const { eventNotifySlot } = await sleep.attach(b)
  expect(eventNotifySlot).toBe(0)
  await sleep.rollback(a2)
  await sleep.rollback({ ...a1, laneId: b.laneId })
  expect(proc.fds.slotTable?.sab).toBe(b.slotTable)
  const slots = new Int32Array(b.slotTable)
  expect(readSharedSlot(slots, fd)?.descId).toBe(proc.fds.require(alias).ofd.slotDescId)
  expect(readSharedSlot(slots, alias)?.descId).toBe(proc.fds.require(fd).ofd.slotDescId)
  expect(env.supervisor.hasLane(b.laneId)).toBe(true)
  await Promise.all([sleep.rollback(b), sleep.rollback(b)])
  expect(proc.fds.slotTable).toBeUndefined()
  expect(env.supervisor.hasLane(b.laneId)).toBe(false)
  expect(proc.threadCancels.size).toBe(0)
  await check()
  await env.processTable.exitProcess(contextKey)
  await expect(sleep.attach(request(incarnation, 4))).rejects.toMatchObject({ errno: Errno.ESRCH })
  expect(env.processTable.getProcess(contextKey)).toBeUndefined()
})

class PartialWriter extends SharedSlotTableWriter {
  writes = 0
  override writeSlot(fd: number, entry: SharedSlotEntry) {
    if (++this.writes === 2) throw new Error("fault in second slot")
    super.writeSlot(fd, entry)
  }
}

test("partial slot hydration is atomic, even with aliases", async () => {
  let fail = true
  const { proc, incarnation, sleep, check, env } = await sleeping((sab) =>
    fail ? new PartialWriter(sab) : new SharedSlotTableWriter(sab),
  )
  const first = request(incarnation, 1)
  await expect(sleep.attach(first)).rejects.toThrow("fault in second slot")
  expect(env.supervisor.hasLane(first.laneId)).toBe(false)
  expect(proc.fds.slotTable).toBeUndefined()
  fail = false
  await expect(sleep.attach(request(incarnation, 1))).rejects.toMatchObject({
    errno: Errno.ECANCELED,
  })
  const next = request(incarnation, 2)
  await sleep.attach(next)
  await check()
  await sleep.rollback(next)
})

test("cancellation during pending activation and exhausted event slots unwind the same attachment", async () => {
  const { env, sleep, proc, incarnation, check } = await sleeping()
  const first = request(incarnation, 1)
  const pending = sleep.attach(first)
  expect(proc.fds.slotTable?.sab).toBe(first.slotTable)
  const cancel = sleep.rollback(first)
  await expect(pending).rejects.toMatchObject({ errno: Errno.ECANCELED })
  await cancel
  expect(proc.fds.slotTable).toBeUndefined()
  expect(proc.threadCancels.size).toBe(0)
  // Admit an extra lane only in the supervisor to reach the event allocator's refusal.
  env.supervisor.setMaxLanes(3)
  const other = env.attachGuest({ ...caller, contextKey: 22 })
  const second = request(incarnation, 2)
  await expect(sleep.attach(second)).rejects.toMatchObject({ errno: Errno.EAGAIN })
  expect(env.supervisor.hasLane(second.laneId)).toBe(false)
  expect(proc.fds.slotTable).toBeUndefined()
  await env.dispatcher.detachLaneSettled(other.laneId)
  const retry = request(incarnation, 3)
  expect(await sleep.attach(retry)).toEqual({ eventNotifySlot: 0 })
  await check()
  await sleep.rollback(retry)
})

function clientLane(key: number, epoch: number, incarnation = 0n) {
  const channel = new MessageChannel()
  const req = { ...request(incarnation, epoch, key + epoch, channel), contextKey: key }
  const client = new VfsGuestClient({
    sab: req.sab,
    laneId: req.laneId,
    slotTable: req.slotTable,
    caller: { ...caller, contextKey: key },
    ownerEpoch: 1,
    doorbellPort: channel.port2,
  })
  cleanups.push(() => client.close())
  return { req, client }
}

async function connect(host: VfsKernelWorkerHost, key: number) {
  const { req, client } = clientLane(key, 0)
  const attached = await host.handleRequest({
    ...req,
    id: key,
    type: KernelRequestType.ATTACH_LANE,
    caller: { ...caller, contextKey: key },
  })
  expect(attached.response.ok).toBe(true)
  return { req, client }
}

test("lost success reply undoes activation, preserves locks and returns the last event slot", async () => {
  const host = new VfsKernelWorkerHost(undefined, { maxLanes: 2 })
  cleanups.push(() => host.dispose())
  const init = await host.handleRequest({
    id: 1,
    type: KernelRequestType.INIT,
    config: { mounts: [{ at: "/", type: "tmpfs" }] },
  })
  expect(init.response.ok).toBe(true)
  const { req: initial, client } = await connect(host, contextKey)
  const peer = await connect(host, 40)
  await client.chdir("/tmp")
  const fd = await client.open("lost", { access: "readwrite", create: true })
  const alias = await client.dup(fd)
  await client.flock(fd, "exclusive")
  await client.fcntlLock(fd, lock)
  const other = await peer.client.open("/tmp/lost", { access: "readwrite" })
  client.close()
  const { response } = await host.handleRequest({
    id: 3,
    type: KernelRequestType.DETACH_SLEEP_CONTEXT,
    contextKey,
    laneId: initial.laneId,
  })
  if (!response.ok || typeof response.result !== "bigint") throw new Error("sleep failed")
  const wake = {
    ...request(response.result, 1),
    id: 4,
    type: KernelRequestType.ATTACH_WAKE_LANE,
  } as const
  const replies: unknown[] = []
  await host.handleRequest(wake, (handled) =>
    postPageReply(
      (reply) => {
        if (reply.ok) throw new Error("send lost")
        replies.push(reply)
      },
      wake,
      handled,
    ),
  )
  expect(replies).toMatchObject([{ ok: false, succeeded: true }])
  await expect(peer.client.flock(other, "exclusive", true)).rejects.toMatchObject({
    errno: Errno.EAGAIN,
  })
  expect(await peer.client.fcntlGetLock(other, lock)).toBeDefined()
  const next = clientLane(contextKey, 2, response.result)
  const retry = await host.handleRequest({
    ...next.req,
    type: KernelRequestType.ATTACH_WAKE_LANE,
    id: 5,
  })
  expect(retry.response).toMatchObject({ ok: true, result: { eventNotifySlot: 0 } })
  expect(new TextDecoder().decode(await next.client.getcwd())).toBe("/tmp")
  expect(next.client.readSlot(alias)?.descId).toBe(next.client.readSlot(fd)?.descId)
  expect(await next.client.seek(alias, 0n, "current")).toBe(0n)
})
