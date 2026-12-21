import { beginLaneAttach } from "../vfs/runtime-bridge.js"
import { WORD_ATTACH_GENERATION } from "../vfs/transport/lane-layout.js"
import { expect, test } from "bun:test"
import {
  bootstrap,
  preview1Executor,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
} from "../browser/worker.js"
import {
  isThreadedWorkerRequest,
  preloadMain,
  requestedProcessModules,
} from "../browser/worker/dependencies.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { PosixTeardownKind, disposeProcessDescriptors } from "../browser/worker/stdio.js"
import { EAGAIN, ENOMEM } from "../core/control/errno.js"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.js"
import { SLEEP_CONTROL_BYTES } from "../core/control/sleep.js"
import type { Stream, Wasi } from "../core/index.js"
import { readOutcome } from "../proc/outcome.js"
import { allocateOwnerRequestArea, OWNER_DOORBELL_BYTES } from "../proc/owner/lane.js"
import { allocateTtyTable } from "../proc/tty/table.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"
import { standaloneRuntimeProcess } from "./fixtures/standalone-runtime-process.js"
import { createTestConnection } from "./fixtures/vfs-test-identity.js"
import { restoreSource, sleepModule, wake } from "./sleep-worker-fixture.js"

const Failure = { LOAD: "load", BIND: "bind", GRANT: "grant", GROW: "grow" } as const
type Failure = (typeof Failure)[keyof typeof Failure]

async function runHidden(failure: Failure) {
  const module = await sleepModule({ startup: "unreachable" })
  const source = restoreSource()
  if (failure === Failure.GROW) {
    const totalBytes = 3 * 65536
    source.snapshot.memory = { kind: "dense", data: new ArrayBuffer(totalBytes), totalBytes }
  }
  const filesystem = createTestConnection()
  const lane = filesystem.client.sab
  Atomics.store(new Int32Array(lane), WORD_ATTACH_GENERATION, beginLaneAttach(lane))
  const attachments = new MessageChannel()
  const transport = createWorkerProcessTransport({ capacity: 4 })
  transport.data = { ttyTable: { buffer: allocateTtyTable() } }
  const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const request: RuntimeWorkerRequest = {
    module,
    args: [],
    env: {},
    controlGrant: { kind: "unbounded" },
    runtimeProcess: { ...standaloneRuntimeProcess(transport), exactDescriptors: true },
    filesystem: filesystem.client,
    continuation: { executable: "/bin/sh", restore: source },
    processOwner: {
      ...allocateOwnerRequestArea(),
      doorbell: new SharedArrayBuffer(OWNER_DOORBELL_BYTES),
      fault: new SharedArrayBuffer(4),
      attachments: attachments.port1,
    },
    sleepControl: new SharedArrayBuffer(SLEEP_CONTROL_BYTES),
    parkLane,
  }
  const messages: RuntimeWorkerMessage[] = []
  const requests: number[] = []
  const outcome = workerProcessState(transport).signals.outcome
  try {
    const host = {
      crossOriginIsolated: true,
      postMessage(message: RuntimeWorkerMessage) {
        messages.push(message)
        if (
          message.type === WorkerMessageType.PHASE &&
          message.name === "instantiate" &&
          failure === Failure.BIND
        )
          throw new Error("binding rejected")
        if (message.type === WorkerMessageType.WAKE_READY)
          Atomics.store(new Int32Array(parkLane), ParkLaneWord.PERMIT, PermitState.REVOKED)
      },
    }
    const loadProcessClient = async () => {
      throw new Error("load rejected")
    }
    await bootstrap(request, preview1Executor, host, {
      loadProcessClient: failure === Failure.LOAD ? loadProcessClient : undefined,
      onFilesystemRequest: (opcode) => {
        requests.push(opcode)
      },
    })
    expect(readOutcome(outcome)).toBeNull()
    expect(requests).toEqual([])
    return messages
  } finally {
    attachments.port1.close()
    attachments.port2.close()
    filesystem.client.port.close()
    filesystem.server.port.close()
  }
}

for (const failure of Object.values(Failure)) {
  test(`hidden Worker ${failure} failure does not select an outcome or exit the filesystem`, async () => {
    const messages = await runHidden(failure)
    const terminal = messages.filter(
      (message) =>
        message.type !== WorkerMessageType.PHASE &&
        message.type !== WorkerMessageType.SHARED_CONTROL_ALLOCATION,
    )
    const failed = {
      type: WorkerMessageType.WAKE_FAILED,
      wake,
      errno: failure === Failure.GROW ? ENOMEM : EAGAIN,
    }
    if (failure === Failure.GRANT) {
      expect(terminal).toMatchObject([{ type: WorkerMessageType.WAKE_READY, wake }, failed])
      return
    }
    expect(terminal).toMatchObject([failed])
    if (failure === Failure.BIND)
      expect(messages).toContainEqual(expect.objectContaining({ name: "instantiate" }))
  })
}

for (const preloaded of [false, true]) {
  test(`private wake loads the TTY materializer without threading, preloaded=${preloaded}`, async () => {
    const request = {
      runtimeProcess: {},
      continuation: { restore: restoreSource() },
    } as unknown as RuntimeWorkerRequest
    if (preloaded) preloadMain(undefined)
    expect(isThreadedWorkerRequest(request)).toBe(false)
    const modules = requestedProcessModules(request)!
    const [relay] = await modules.host
    await modules.client
    expect(relay?.installRelayedTerminals).toBeFunction()
  })
}

test("sleep teardown forgets open descriptors and leaves POSIX locks held even when dropping watches fails", () => {
  const actions: string[] = []
  const wasi = {
    dropWatches() {
      throw new Error("watch error")
    },
    releasePosixLocks() {
      actions.push("unlock")
    },
    descriptors: {
      hasResource: () => false,
      dispose() {
        actions.push("close")
      },
      forget() {
        actions.push("forget")
      },
    },
  } as unknown as Wasi
  const stream = {
    close() {
      actions.push("discard")
    },
  } as Stream
  expect(() =>
    disposeProcessDescriptors(wasi, [stream, stream], { kind: PosixTeardownKind.SLEEP_DETACH }),
  ).toThrow(AggregateError)
  expect(actions).toEqual(["forget", "discard"])
})
