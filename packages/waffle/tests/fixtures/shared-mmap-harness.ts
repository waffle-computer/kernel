import { expect } from "bun:test"
import { VfsErrnoError, type ErrnoCode } from "../../vfs/errno.js"
import { VfsEngine } from "../../vfs/engine.js"
import { FsContextTable } from "../../vfs/kernel/process-table.js"
import { TmpfsBudget, TmpfsDriver } from "../../vfs/tmpfs.js"
import { ROOT_CALLER, type ContextKey } from "../../vfs/types.js"
import { LaneSupervisor, VfsGuestClient, VfsKernelDispatcher } from "../../vfs/transport/index.js"

export async function expectVfsErrno(
  promise: Promise<unknown>,
  expected: ErrnoCode,
): Promise<void> {
  try {
    await promise
    throw new Error(`Expected VfsErrnoError(${expected}), succeeded`)
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError)
    expect((err as VfsErrnoError).errno).toBe(expected)
  }
}

export interface SingleProducerVfsHarness {
  readonly engine: VfsEngine
  readonly budget: TmpfsBudget
  readonly processTable: FsContextTable
  readonly dispatcher: VfsKernelDispatcher
  readonly guest: VfsGuestClient
  readonly contextKey: ContextKey
  readonly memory: WebAssembly.Memory
  readonly guestBytes: Uint8Array
  readonly close: () => Promise<void>
}

export async function createSingleProducerVfsHarness(
  budgetBytes = 2 * 1024 * 1024,
): Promise<SingleProducerVfsHarness> {
  const budget = new TmpfsBudget(budgetBytes)
  const rootTmpfs = new TmpfsDriver({ volumeId: "shm-test-root", budget })
  const engine = new VfsEngine({ tmpfsBudget: budget })
  await engine.mount({ at: "/", driver: rootTmpfs, type: "tmpfs" })

  const memory = new WebAssembly.Memory({ initial: 4, maximum: 8, shared: true })
  const guestBytes = new Uint8Array(memory.buffer)
  const supervisor = new LaneSupervisor()
  const processTable = new FsContextTable(engine)
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    processTable,
    sharedMappingHost: {
      requestProducerMemory: async () => ({ memory, attachSeq: 1 }),
      notifyProducerMemoryDetached: () => {},
    },
  })

  const lane = supervisor.admitLane()
  const ch = new MessageChannel()
  const contextKey = 1 as ContextKey
  const caller = { ...ROOT_CALLER, contextKey }
  processTable.createProcess({ contextKey, task: { taskPid: contextKey }, caller })
  dispatcher.attachLane(lane.view, ch.port1, { caller })
  const guest = new VfsGuestClient({
    laneId: lane.view.laneId,
    sab: lane.view.sab,
    doorbellPort: ch.port2,
    ownerEpoch: lane.ownerEpoch,
    caller,
  })

  const close = async () => {
    guest.close()
    await dispatcher.close()
    ch.port1.close()
    ch.port2.close()
  }
  return { engine, budget, processTable, dispatcher, guest, contextKey, memory, guestBytes, close }
}
