import { expect, test } from "bun:test"
import { bootstrap, preview1Executor, type RuntimeWorkerMessage } from "../browser/worker.js"
import { RestoreKind, type SleepRestoreSource } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { EAGAIN } from "../core/control/errno.js"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.js"
import {
  SLEEP_CONTROL_BYTES,
  SLEEP_YIELD_RC,
  SleepControl,
  type SleepWait,
} from "../core/control/sleep.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { compileInterruptibleOwned } from "../interrupt/loader-internal.js"
import { extractRewindMap, lazyOrdinalsOf } from "../interrupt/rewind-map.js"
import { loadWafflify } from "../interrupt/wafflify.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { RIGHTS_ALL } from "../core/rights.js"
import { readOutcome } from "../proc/outcome.js"
import { allocateOwnerRequestArea, OWNER_DOORBELL_BYTES } from "../proc/owner/lane.js"
import * as client from "../proc/worker-client.js"
import { beginLaneAttach } from "../vfs/runtime-bridge.js"
import { WORD_ATTACH_GENERATION } from "../vfs/transport/lane-layout.js"
import { standaloneRuntimeProcess } from "./fixtures/standalone-runtime-process.js"
import { createTestConnection } from "./fixtures/vfs-test-identity.js"
import { SleepGuest, TOKEN } from "./sleep-wait-guest.js"
import { sleepModule, wake } from "./sleep-worker-fixture.js"

async function runImage(
  module: WebAssembly.Module,
  restore?: SleepRestoreSource,
): Promise<SleepRestoreSource> {
  const guest = new SleepGuest()
  const sleepControl = new SharedArrayBuffer(SLEEP_CONTROL_BYTES)
  const control = new SleepControl(sleepControl)
  const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const grant = () =>
    Atomics.store(new Int32Array(parkLane), ParkLaneWord.PERMIT, PermitState.GRANTED)
  if (!restore) grant()
  const transport = client.createWorkerProcessTransport({ capacity: 4 })
  transport.data = { ttyTable: { buffer: guest.table } }
  const key = {
    sourceImageKey: 19,
    generation: transport.generation,
    pid: transport.pid,
    attemptId: 12,
  }
  const events: string[] = []
  let wait: SleepWait | undefined
  // Only the owner replies and already-authorized descriptor are supplied by this fixture.
  class ImageClient extends client.WorkerProcessClient {
    constructor(options: client.WorkerProcessClientOptions) {
      super(options)
      options.descriptors.attachKernelControl(undefined)
      options.descriptors.openAt(0, guest.terminal, RIGHTS_ALL, RIGHTS_ALL)
    }
    installBindings() {
      if (restore) throw new Error("wake must not install launch bindings")
    }
    sleepReserve(received: SleepWait) {
      events.push("reserve")
      wait = received
      return key
    }
    sleepFinish(id: number, errno: number) {
      events.push("finish")
      expect([id, errno]).toEqual([key.attemptId, 0])
      return 0
    }
  }
  const messages: RuntimeWorkerMessage[] = []
  const host = {
    crossOriginIsolated: true,
    postMessage(message: RuntimeWorkerMessage, transfer?: Transferable[]) {
      messages.push(structuredClone(message, { transfer }))
      if (message.type === WorkerMessageType.WAKE_READY) grant()
      if (message.type === WorkerMessageType.SLEEP_ELIGIBLE) {
        guest.parkRead()
        expect(control.request(TOKEN)).toBe(true)
      }
      if (
        message.type === WorkerMessageType.SLEEP_CAPTURE ||
        message.type === WorkerMessageType.SLEEP_EXITED
      )
        events.push(message.type)
    },
  }
  // A wake with no input yet makes one nonparking probe and then goes back to sleep.
  if (restore) guest.onWait = () => guest.complete(guest.claim(), -EAGAIN)
  const filesystem = createTestConnection()
  const lane = filesystem.client.sab
  Atomics.store(new Int32Array(lane), WORD_ATTACH_GENERATION, beginLaneAttach(lane))
  const attachments = new MessageChannel()
  try {
    await bootstrap(
      {
        module,
        args: [],
        env: {},
        controlGrant: { kind: "unbounded" },
        runtimeProcess: { ...standaloneRuntimeProcess(transport), exactDescriptors: true },
        filesystem: filesystem.client,
        continuation: { executable: "/bin/sh", restore },
        processOwner: {
          ...allocateOwnerRequestArea(),
          doorbell: new SharedArrayBuffer(OWNER_DOORBELL_BYTES),
          fault: new SharedArrayBuffer(4),
          attachments: attachments.port1,
        },
        sleepControl,
        parkLane,
      },
      preview1Executor,
      host,
      {
        loadProcessClient: async () => ({ ...client, WorkerProcessClient: ImageClient }),
      },
    )
    const captured = messages.find((message) => message.type === WorkerMessageType.SLEEP_CAPTURE)
    if (!wait || !captured) throw new Error("missing capture: " + JSON.stringify(messages))
    expect(events).toEqual(["reserve", "sleep-capture", "finish", "sleep-exited"])
    expect(captured.joinKey).toEqual(key)
    expect(readOutcome(client.workerProcessState(transport).signals.outcome)).toBeNull()
    expect(control.waitingSince()).toBeUndefined()
    expect(control.requested()).toBe(0)
    expect(messages.some((message) => message.type === WorkerMessageType.EXIT)).toBe(false)
    return { kind: RestoreKind.SLEEP, wait, wake, snapshot: captured.snapshot }
  } finally {
    attachments.port1.close()
    attachments.port2.close()
    filesystem.client.port.close()
    filesystem.server.port.close()
  }
}

test("both Worker completion paths detach after the owner joins the capture, without process exit", async () => {
  const module = await sleepModule()
  const first = await runImage(module)
  const second = await runImage(module, first)
  expect(second.wait).toEqual(first.wait)
})

test("a generated sleep leaf rewinds, retries the same read and captures the next generation", async () => {
  const arena = 1024
  const args = `(i32.const ${arena}) (i32.const ${abi.static_arena.bytes})`
  // Reading an immutable reference global keeps the rewind copy in the main module, without a companion service.
  const bytes = await compileWat(
    "sleep-leaf.wat",
    `(module
      (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
      (import "runtime_proc" "sleep_read" (func $read (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "sleep_reserve" (func $reserve (param i32 i32) (result i32)))
      (import "runtime_proc" "sleep_resume" (func $resume (result i32)))
      (memory (export "memory") 2 4)
      (global $ref funcref (ref.null func))
      (data (i32.const 256) "\\00\\02\\00\\00\\07\\00\\00\\00")
      (func (export "_start")
        (drop (global.get $ref))
        (loop $retry
          (if (i32.ne (call $read (i32.const 0) (i32.const 256) (i32.const 1) (i32.const 280))
                      (i32.const ${SLEEP_YIELD_RC})) (then unreachable))
          (if (call $reserve ${args}) (then unreachable))
          (drop (call $suspend ${args}))
          (if (call $resume) (then unreachable))
          (br $retry))))`,
  )
  const prepare = await loadWafflify()
  const prepared = prepare(bytes, InterruptProfile.Ordinary)
  expect(lazyOrdinalsOf(extractRewindMap(prepared.bytes))).toHaveLength(0)
  const module = await compileInterruptibleOwned(prepared.bytes, InterruptProfile.Ordinary, {
    prepared: prepared.receipt,
  })
  const first = await runImage(module)
  const second = await runImage(module, first)
  expect(first.snapshot.arena).toBe(arena)
  expect(second.snapshot.generation).toBe(first.snapshot.generation + 1)
  expect(second.snapshot.top).toBe(first.snapshot.top)
  expect(second.wait).toEqual(first.wait)
})
