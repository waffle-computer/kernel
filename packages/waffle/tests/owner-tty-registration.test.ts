import { afterEach, expect, test } from "bun:test"
import { ENOSPC } from "../core/control/errno.js"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.js"
import { collectDirectoryProcess } from "../proc/directory.js"
import { allocateOwnerRequestArea } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { HOST_TTY_IMAGE_KEY } from "../proc/tty/caller.js"
import { DEFAULT_COMMAND_PTY_CAPACITY } from "../proc/tty/table.js"
import { ProcessExitKind, Signal } from "../proc/types.js"
import type { WorkerProcessTransport } from "../proc/worker-client.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { mountOwnerRoot } from "./fixtures/owner-root.js"
import { reserveOwnerChild } from "./owner-harness.js"

const INIT_PID = 1
const ROOT = 1
const SOURCE = 2
const SUCCESSOR = 3
const OTHER = 4
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop()
})

function terminals() {
  const { service, leader, pages } = mountOwnerRoot(
    { key: ROOT, contextKey: 0, reaperPid: INIT_PID },
    cleanup,
  )
  cleanup.unshift(() => service.handle({ type: OwnerControlType.RELEASE_ROOT, key: ROOT }))
  let id = 0
  function open() {
    service.handle({
      type: OwnerControlType.HOST_TTY_OPEN,
      root: ROOT,
      id: ++id,
      cols: 80,
      rows: 24,
    })
    const message = pages.at(-1)
    if (message?.type !== OwnerPageType.HOST_TTY_OPENED) throw new Error("missing PTY reply")
    return message
  }
  function retain(imageKey: number, endpointId: number) {
    service.handle({
      type: OwnerControlType.TTY_RETAIN_TRANSFER,
      root: ROOT,
      id: ++id,
      imageKey,
      endpointId,
    })
    const message = pages.at(-1)
    if (message?.type !== OwnerPageType.TTY_TRANSFER_RETAINED || !message.transfer)
      throw new Error("missing slave transfer")
    return message.transfer
  }
  function register(
    process: WorkerProcessTransport,
    key: number,
    ttyTransfers: readonly number[],
    generation = process.generation,
  ) {
    const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
    service.handle({
      type: OwnerControlType.IMAGE,
      root: ROOT,
      key,
      directory: process.directory,
      slot: process.slot,
      pid: process.pid,
      generation,
      contextKey: key,
      caller: { ...ROOT_CALLER, contextKey: key },
      parkLane,
      ttyTransfers,
      ...allocateOwnerRequestArea(),
    })
    return new Int32Array(parkLane)[ParkLaneWord.PERMIT]
  }
  for (let i = 1; i < DEFAULT_COMMAND_PTY_CAPACITY; i++) expect(open().ok).toBe(true)
  const master = open()
  expect(master.slot).toBe(DEFAULT_COMMAND_PTY_CAPACITY - 1)
  const slave = retain(HOST_TTY_IMAGE_KEY, master.endpointId!)
  const child = reserveOwnerChild(leader)
  expect(register(child, SOURCE, [slave.transferId])).toBe(PermitState.GRANTED)
  service.handle({
    type: OwnerControlType.HOST_TTY_CLOSE,
    root: ROOT,
    endpointId: master.endpointId!,
  })
  return {
    service,
    leader,
    pages,
    open,
    register,
    child,
    master,
    transfer: () => retain(SOURCE, slave.endpointId).transferId,
  }
}

test("a refused exec registration releases only its own slave transfers after the child was reaped", () => {
  const { service, leader, pages, open, register, child, master, transfer } = terminals()
  const { pid, slot, generation } = child
  const source = { root: ROOT, pid, slot, generation }
  const pending = transfer()
  service.handle({
    type: OwnerControlType.EXEC_SEAL,
    ...source,
    id: 1,
    key: SOURCE,
    threadCpuMicros: 0,
  })
  expect(pages.at(-1)).toMatchObject({ type: OwnerPageType.EXEC_SEALED, ok: true })
  const successor = transfer()
  service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: SOURCE })
  service.handle({ type: OwnerControlType.IMAGE_STOPPED, ...source, key: SOURCE, logicalPid: pid })
  service.handle({
    type: OwnerControlType.EXEC_COMMIT,
    ...source,
    id: 2,
    guest: true,
    contextKey: SUCCESSOR,
  })
  expect(pages.at(-1)).toMatchObject({ type: OwnerPageType.EXEC_COMMITTED, ok: true })

  // The successor registration is stale by the time the owner handles it.
  service.handle({
    type: OwnerControlType.SIGNAL_PID,
    id: 3,
    root: ROOT,
    pid,
    signal: Signal.SIGHUP,
  })
  service.handle({ type: OwnerControlType.CONFIRM_PROCESS, id: 4, root: ROOT, pid, slot })
  expect(collectDirectoryProcess(child)).toMatchObject({
    kind: ProcessExitKind.SIGNALED,
    code: Signal.SIGHUP,
  })
  expect(register(child, SUCCESSOR, [successor], generation + 1)).toBe(PermitState.REVOKED)
  service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: SUCCESSOR })

  // A different launch still owns a transfer of this same end. It can adopt and close it.
  expect(open()).toMatchObject({ ok: false, errno: ENOSPC })
  expect(register(reserveOwnerChild(leader), OTHER, [pending])).toBe(PermitState.GRANTED)
  expect(open()).toMatchObject({ ok: false, errno: ENOSPC })
  service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: OTHER })
  expect(open()).toMatchObject({ ok: true, slot: master.slot, generation: master.generation! + 1 })
})

test("shutdown refuses a launch and returns all the transfers it carried", () => {
  const { service, open, register, leader, master, transfer } = terminals()
  const next = reserveOwnerChild(leader)
  const transfers = [transfer(), transfer()]
  service.handle({ type: OwnerControlType.RETIRE_IMAGE, key: SOURCE })
  service.handle({ type: OwnerControlType.BOOT_FORCE_STOP, root: ROOT, id: 1 })
  expect(open()).toMatchObject({ ok: false, errno: ENOSPC })
  expect(register(next, OTHER, transfers)).toBe(PermitState.REVOKED)
  expect(open()).toMatchObject({ ok: true, slot: master.slot, generation: master.generation! + 1 })
})
