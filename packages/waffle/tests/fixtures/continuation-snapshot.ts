import { capture } from "../../browser/worker/capture.js"
import { CommandContinuation } from "../../browser/worker/continuation.js"
import type { LiveBindings, Runner } from "../../browser/worker/continuation-types.js"
import type {
  CapturedImage,
  RuntimeWorkerMessage,
  RuntimeWorkerRequest,
} from "../../browser/worker/contracts.js"
import { WorkerMessageType } from "../../browser/worker/message-types.js"
import { restoreCommand } from "../../browser/worker/restore.js"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../../core/control/park-lane.js"
import { resumeCommand } from "../../core/wasi.js"
import type { ActiveDataRange } from "../../memory/active-data.js"
import { seedEmptyArenaBuffer } from "./continuation-owner.js"

export function seedArena(memory: WebAssembly.Memory, generation = 1): void {
  seedEmptyArenaBuffer(memory.buffer, generation)
}

export function capturePrivateSnapshot(memory: WebAssembly.Memory, id = 1) {
  let postedMessage: RuntimeWorkerMessage | undefined
  let postedTransfer: Transferable[] | undefined
  let finishErrno = -1
  const live = {
    checkActive: () => {},
    wasi: { state: { rootedSnapshot: true } },
    client: {
      continuationFinish: (_id: number, errno: number) => {
        finishErrno = errno
        return 0
      },
    },
  } as unknown as LiveBindings
  capture(
    { memory, arena: () => 0 } as unknown as Runner,
    id,
    live,
    (message, transfer) => {
      postedMessage = message
      postedTransfer = transfer
    },
    false,
  )
  if (postedMessage?.type !== WorkerMessageType.CAPTURE) {
    throw new Error("expected CAPTURE message")
  }
  return {
    snapshot: postedMessage.snapshot,
    transfer: postedTransfer ?? [],
    finishErrno,
  }
}

/** Restore `snapshot` into a fresh instance of `module`, as a fork child's Worker does. */
export async function restoreSnapshot(
  module: WebAssembly.Module,
  snapshot: CapturedImage,
  activeData?: ActiveDataRange,
) {
  const control = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const fault = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  Atomics.store(new Int32Array(parkLane), ParkLaneWord.PERMIT, PermitState.GRANTED)
  const posted: RuntimeWorkerMessage[] = []
  let restoredMemory: WebAssembly.Memory | undefined
  let resumed = false
  const command = new CommandContinuation(
    {
      module,
      parkLane,
      processOwner: { fault },
    } as unknown as RuntimeWorkerRequest,
    (message) => posted.push(message),
  )
  const stubWasi = {
    [resumeCommand]: () => {},
    descriptors: { superviseKernelWaits: () => {} },
    state: { opts: { fs: {} } },
  } as never
  const activate = (instance: WebAssembly.Instance) => {
    restoredMemory = instance.exports.memory as WebAssembly.Memory
    command.bind(instance, {
      wasi: stubWasi,
      client: {} as never,
      dispatcher: {} as never,
      imports: {
        probe: {
          after_resume: () => {
            resumed = true
          },
        },
      },
      checkActive: () => {},
    })
  }
  await restoreCommand(command, { control, snapshot, activeData }, activate)
  return { memory: restoredMemory, posted, resumed }
}

export function assertAllZero(bytes: Uint8Array, start: number, end: number): void {
  for (let offset = start; offset < end; offset++) {
    if (bytes[offset] !== 0) {
      throw new Error(`expected zero at byte ${offset}, saw ${bytes[offset]}`)
    }
  }
}
