import { expect } from "bun:test"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.ts"
import { SleepWaitKind, type SleepWait, type WakeIdentity } from "../core/control/sleep.ts"
import { directoryState, releaseDirectoryStampUnit } from "../proc/directory.ts"
import { allocateOwnerRequestArea, OwnerRequestLane } from "../proc/owner/lane.ts"
import { OwnerControlType as Control, OwnerPageType as Page } from "../proc/owner/message-types.ts"
import { bindRootContext } from "../proc/owner/procfs.ts"
import {
  decodeSleepJoinKey,
  encodeSleepReserve,
  writeSleepFinish,
} from "../proc/owner/continuation/sleep-codec.ts"
import type { OwnerPageMessage } from "../proc/owner/service.ts"
import { HOST_TTY_IMAGE_KEY } from "../proc/tty/caller.ts"
import { ROOT_CALLER } from "../vfs/types.ts"
import { mountOwnerRoot } from "./fixtures/owner-root.ts"
import { eventually } from "./fixtures/relay-lanes.ts"
import { createKernelEnv } from "./helpers/authority-kernel-env.ts"
import { reserveOwnerChild } from "./owner-harness.ts"

const root = 1
const contextKey = 30
export async function sleepOwner(cleanup: (() => Promise<void>)[], eligible = true) {
  const kernel = await createKernelEnv()
  const stops: (() => void)[] = []
  const deadlines = new Set<() => void>()
  const { service, pages, leader, doorbell } = mountOwnerRoot(
    { key: root, contextKey: root, reaperPid: 1 },
    stops,
    {
      armSleepDeadline(expire) {
        deadlines.add(expire)
        return () => deadlines.delete(expire)
      },
    },
  )
  const send = service.handle.bind(service)
  cleanup.push(async () => {
    send({ type: Control.RELEASE_ROOT, key: root })
    send({ type: Control.KERNEL_STOPPED })
    for (const stop of stops) stop()
    await kernel.dispose()
  })
  const child = reserveOwnerChild(leader)
  releaseDirectoryStampUnit(child)
  const { pid, slot, generation, directory } = child
  const caller = { ...ROOT_CALLER, contextKey }
  bindRootContext(directory, slot, pid, contextKey)
  if (eligible) kernel.attachGuest(caller)
  const authority = await kernel.attachAuthority()
  send({ type: Control.KERNEL, lane: authority.sab, epoch: kernel.supervisor.ownerEpoch })
  let id = 0
  function messages<T extends OwnerPageMessage["type"]>(type: T) {
    return pages.filter((m): m is Extract<OwnerPageMessage, { type: T }> => m.type === type)
  }
  function last<T extends OwnerPageMessage["type"]>(type: T) {
    const message = messages(type).at(-1)
    if (!message) throw new Error("Missing " + type)
    return message
  }
  send({ type: Control.HOST_TTY_OPEN, root, id: ++id, cols: 80, rows: 24 })
  const master = last(Page.HOST_TTY_OPENED).endpointId!
  function retain(imageKey: number, endpointId: number) {
    send({ type: Control.TTY_RETAIN_TRANSFER, root, id: ++id, imageKey, endpointId })
    return last(Page.TTY_TRANSFER_RETAINED)
  }
  const transfer = retain(HOST_TTY_IMAGE_KEY, master).transfer!
  const { endpointId } = transfer
  const wait: SleepWait = {
    kind: SleepWaitKind.READ,
    endpointId,
    generation: transfer.generation,
    maxBytes: 4,
  }
  const row = directoryState(child)
  let nextKey = 10
  function register(sleepWake?: WakeIdentity) {
    const key = ++nextKey
    const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
    const area = allocateOwnerRequestArea()
    const lane = new OwnerRequestLane(area, doorbell)
    const permit = () => Atomics.load(new Int32Array(parkLane), ParkLaneWord.PERMIT)
    send({
      type: Control.IMAGE,
      ...area,
      root,
      pid,
      slot,
      generation,
      directory,
      key,
      caller,
      contextKey,
      continuation: true,
      parkLane,
      sleepWake,
      ttyTransfers: sleepWake ? undefined : [transfer.transferId],
    })
    return { key, lane, permit }
  }
  const first = register()
  expect(first.permit()).toBe(PermitState.GRANTED)
  const stopped = (key: number) =>
    send({ type: Control.IMAGE_STOPPED, root, pid, generation, key, logicalPid: pid })
  async function retire(key: number) {
    send({ type: Control.RETIRE_IMAGE, key })
    await eventually(() => messages(Page.IMAGE_SETTLED).some((m) => m.key === key), true)
  }
  function write() {
    send({
      type: Control.HOST_TTY_WRITE,
      root,
      id: ++id,
      endpointId: master,
      bytes: new Uint8Array([65, 10]),
    })
    expect(last(Page.HOST_TTY_WRITTEN).consumed).toBe(2)
  }
  function signal(signal: number) {
    send({ type: Control.SIGNAL_PID, root, pid, id: ++id, signal })
    expect(last(Page.SIGNAL_RESULT).ok).toBe(true)
  }
  async function begin(lane = first.lane, request: SleepWait = wait) {
    const before = messages(Page.SLEEP_BEGIN).length
    const attemptId = lane.publish(encodeSleepReserve(request))
    await eventually(
      () => messages(Page.SLEEP_BEGIN).length > before || lane.result(attemptId) !== undefined,
      true,
    )
    expect(lane.result(attemptId)).toBeUndefined()
    const { joinKey } = last(Page.SLEEP_BEGIN)
    expect(joinKey.attemptId).toBe(attemptId)
    const ack = (ok = true) => send({ type: Control.SLEEP_BEGIN_ACK, joinKey, ok })
    const stored = () => send({ type: Control.SLEEP_CAPTURE_STORED, joinKey })
    const finish = (errno = 0, threadCpuMicros = 0) =>
      lane.publishFinish(
        attemptId,
        writeSleepFinish(lane.scratch, lane.scratchView, attemptId, errno, threadCpuMicros),
      )
    return { ack, stored, finish, joinKey, attemptId, lane }
  }
  async function reserve(lane = first.lane, request: SleepWait = wait) {
    const attempt = await begin(lane, request)
    attempt.ack()
    const { attemptId } = attempt
    expect(lane.result(attemptId)).toBe(0)
    expect(decodeSleepJoinKey(lane.reply(attemptId))).toEqual(attempt.joinKey)
    lane.reserveFinish(attemptId)
    return attempt
  }
  async function commit(image = first, request: SleepWait = wait) {
    const attempt = await reserve(image.lane, request)
    attempt.stored()
    const id = attempt.finish()
    await eventually(() => image.lane.result(id), 0)
    return last(Page.SLEEP_COMMITTED)
  }
  async function sleep(image = first) {
    const message = await commit(image)
    await retire(image.key)
    stopped(image.key)
    return message.sleepId
  }
  return {
    send,
    first,
    register,
    messages,
    last,
    stopped,
    retire,
    write,
    signal,
    begin,
    reserve,
    commit,
    sleep,
    wait,
    row,
    child,
    leader,
    deadlines,
    kernel,
    confirm: () => send({ type: Control.CONFIRM_PROCESS, root, pid, slot, id: ++id }),
    force: () => send({ type: Control.BOOT_FORCE_STOP, root, id: ++id }),
    release: () => send({ type: Control.RELEASE_ROOT, key: root }),
    releaseHold: () => send({ type: Control.TTY_RELEASE_HOLD, contextKey, endpointId }),
    held: (key: number) => retain(key, endpointId).ok,
  }
}
