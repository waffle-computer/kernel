import { DescriptorTable } from "../core/descriptors.js"
import { WasmSleepImport } from "../memory/wasm-format.js"
import { expect, test } from "bun:test"
import { CommandContinuation } from "../browser/worker/continuation.js"
import { ForkError, type LiveBindings } from "../browser/worker/continuation-types.js"
import {
  CapturedMemoryKind,
  type RuntimeWorkerHost,
  type RuntimeWorkerMessage,
  type RuntimeWorkerRequest,
} from "../browser/worker/contracts.js"
import { CompletionKind, WorkerMessageType } from "../browser/worker/message-types.js"
import { restoreCommand, restoreSleep } from "../browser/worker/restore.js"
import { HiddenWake, WorkerSleep } from "../browser/worker/sleep/worker-sleep.js"
import { EAGAIN, ENOMEM } from "../core/control/errno.js"
import { PARK_LANE_BYTES, ParkLaneWord, PermitState } from "../core/control/park-lane.js"
import {
  SLEEP_CONTROL_BYTES,
  SLEEP_YIELD_RC,
  SleepWaitKind,
  type SleepWait,
} from "../core/control/sleep.js"
import { resumeCommand } from "../core/wasi.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import { seedEmptyArenaBuffer } from "./fixtures/continuation-owner.js"
import { restoreSource, sleepModule, wait, wake } from "./sleep-worker-fixture.js"

const THREAD_CPU_MICROS = 1250.5

const key = { sourceImageKey: 9, attemptId: 12, pid: 5, generation: 2 }
const token = 17

interface Options {
  refuse?: boolean
  abort?: boolean
  throwPost?: boolean
  revoke?: boolean
  resleep?: boolean
  blocked?: boolean
  nested?: boolean
  lazyOrdinals?: number[]
}

function fixture(module: WebAssembly.Module, options: Options = {}) {
  const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const words = new Int32Array(parkLane)
  const posted: RuntimeWorkerMessage[] = []
  const events: string[] = []
  const replies: number[] = []
  const retries: unknown[] = []
  const dispatcher = new SignalDispatcher({ signalView: () => undefined, checkFatal() {} })
  const request = {
    module,
    controlGrant: { kind: "unbounded" },
    sleepControl: new SharedArrayBuffer(SLEEP_CONTROL_BYTES),
    parkLane,
    runtimeProcess: { exactDescriptors: true, bindings: [] },
    processOwner: { fault: new SharedArrayBuffer(4) },
    continuation: { executable: "/bin/shell", lazyOrdinals: options.lazyOrdinals },
  } as unknown as RuntimeWorkerRequest
  const post: RuntimeWorkerHost["postMessage"] = (message, transfer) => {
    events.push(message.type)
    if (message.type === WorkerMessageType.SLEEP_CAPTURE && options.throwPost)
      throw new Error("post failed")
    if (message.type === WorkerMessageType.WAKE_READY)
      Atomics.store(
        words,
        ParkLaneWord.PERMIT,
        options.revoke ? PermitState.REVOKED : PermitState.GRANTED,
      )
    posted.push(structuredClone(message, { transfer }))
  }
  const command = new CommandContinuation(request, post, WorkerSleep)
  const sleep = command.sleep!
  const read = () => {
    const retry = sleep.retry()
    if (retry) {
      expect(dispatcher.isInCriticalSection).toBe(false)
      retries.push(retry)
      if (!options.resleep || retry.refused) return 0
    }
    if (!sleep.eligible()) return -EAGAIN
    sleep.advertise()
    sleep.yield(wait, token)
    return SLEEP_YIELD_RC
  }
  let nested: (() => number) | undefined
  const checkpoint = () => {
    if (nested) expect(nested()).toBe(-EAGAIN)
    return 0
  }
  const live = {
    dispatcher,
    wasi: {
      state: {
        rootedSnapshot: true,
        opts: { fs: {}, cpuClock: () => ({ threadTime: () => THREAD_CPU_MICROS }) },
      },
      descriptors: new DescriptorTable(),
      [resumeCommand]() {
        events.push("activate")
      },
    },
    client: {
      hasLiveSibling: () => false,
      sleepReserve(received: SleepWait) {
        expect(received).toBe(wait)
        expect(dispatcher.forkDeferred).toBe(true)
        events.push("reserve")
        return options.refuse ? -EAGAIN : key
      },
      sleepFinish(id: number, errno: number, threadCpuMicros: number) {
        expect(id).toBe(key.attemptId)
        if (!errno) expect(threadCpuMicros).toBe(THREAD_CPU_MICROS)
        events.push("finish")
        replies.push(errno)
        return options.abort || errno ? -EAGAIN : 0
      },
    },
    imports: {
      runtime_proc: {
        [WasmSleepImport.READ]: read,
        [WasmSleepImport.PPOLL]: read,
        __waffle_fatal: checkpoint,
      },
    },
    canSleep: () => !options.blocked,
    checkActive() {},
  } as unknown as LiveBindings
  function launch(dense = false) {
    const imports = command.imports(true)
    if (options.nested) nested = imports.runtime_proc![WasmSleepImport.READ] as () => number
    const instance = new WebAssembly.Instance(module, imports)
    const memory = instance.exports.memory as WebAssembly.Memory
    if (dense) new Uint8Array(memory.buffer).fill(1)
    seedEmptyArenaBuffer(memory.buffer)
    command.bind(instance, live)
    const start = instance.exports._start as () => void
    start()
    return command.complete(null)
  }
  function restore(source = restoreSource()) {
    const attempt = new HiddenWake(source)
    return restoreSleep(
      command,
      attempt,
      () => {
        events.push("stage")
        return live
      },
      () => events.push("grant"),
    )
  }
  return { command, posted, events, replies, retries, dispatcher, launch, restore }
}

for (const dense of [false, true]) {
  test(`private capture survives repeated restore and immediate sleep, dense=${dense}`, async () => {
    const module = await sleepModule()
    let run = fixture(module)
    expect(run.launch(dense)).toEqual({ kind: CompletionKind.SLEEP })
    expect(run.events).toEqual(["sleep-eligible", "reserve", "sleep-capture", "finish"])
    for (let i = 1; i <= 3; i++) {
      const message = run.posted.find((data) => data.type === WorkerMessageType.SLEEP_CAPTURE)!
      expect(message.joinKey).toEqual(key)
      expect(message.snapshot.memory?.kind).toBe(
        dense ? CapturedMemoryKind.DENSE : CapturedMemoryKind.SPARSE,
      )
      expect(run.replies).toEqual([0])
      const source = {
        ...restoreSource(),
        snapshot: message.snapshot,
        wake: { sleepId: i, wakeEpoch: i },
      }
      run = fixture(module, { resleep: i < 3 })
      const completion = run.restore(source)
      expect(completion.kind).toBe(i < 3 ? CompletionKind.SLEEP : CompletionKind.EXIT)
      expect(run.events.slice(0, 4)).toEqual(["stage", "wake-ready", "grant", "activate"])
      expect(run.retries).toMatchObject([{ wait, sleepId: i, refused: false }])
      expect(source.snapshot.memory!.data.byteLength).toBe(0)
    }
  })
}

test("preflight, companion and owner refusal defer handlers until one ordinary retry", async () => {
  const module = await sleepModule()
  const runs = [
    fixture(await sleepModule({ preflight: -ENOMEM })),
    fixture(module, { lazyOrdinals: [1] }),
    fixture(module, { refuse: true }),
  ]
  for (const run of runs) {
    expect(run.launch().kind).toBe(CompletionKind.EXIT)
    expect(run.dispatcher.isInCriticalSection).toBe(false)
    expect(run.retries).toMatchObject([{ wait, refused: true }])
    expect(run.posted).toEqual([{ type: "sleep-eligible" }, { type: "sleep-refused", token }])
    expect(run.replies).toEqual([])
  }
  expect(runs.map((run) => run.events.includes("reserve"))).toEqual([false, false, true])
})

for (const throwPost of [false, true]) {
  test(`capture abort rewinds in place with an intact arena, failed send=${throwPost}`, async () => {
    const run = fixture(await sleepModule(), { abort: true, throwPost })
    expect(run.launch().kind).toBe(CompletionKind.EXIT)
    expect(run.replies).toEqual([throwPost ? EAGAIN : 0])
    expect(run.retries).toMatchObject([{ wait, refused: true }])
    expect(run.dispatcher.isInCriticalSection).toBe(false)
    expect(run.posted.at(-1)).toEqual({ type: WorkerMessageType.SLEEP_REFUSED, token })
  })
}

test("sleep is unavailable during an exec handoff or an existing critical section", async () => {
  const module = await sleepModule()
  const blocked = fixture(module, { blocked: true })
  const critical = fixture(module)
  critical.dispatcher.enterCritical()
  for (const run of [blocked, critical]) {
    expect(run.launch().kind).toBe(CompletionKind.EXIT)
    expect(run.events).toEqual([])
  }
  expect(critical.dispatcher.forkDeferred).toBe(true)
})

test("only the matching resume leaf can cross a hidden gate", async () => {
  const sleeping = fixture(await sleepModule({ rewind: "(drop (call $fork))" }))
  expect(() => sleeping.restore()).toThrow(ForkError.Closed)
  expect(sleeping.events).toEqual(["stage"])
  const fork = fixture(await sleepModule())
  const control = new SharedArrayBuffer(4)
  await restoreCommand(fork.command, { control, snapshot: restoreSource().snapshot }, () => {
    throw new Error("unexpected fork activation")
  })
  expect(fork.posted).toMatchObject([
    { type: WorkerMessageType.RESTORE_FAILED, message: expect.stringContaining(ForkError.Closed) },
  ])
})

test("revoked sleep grant cannot publish staged bindings or retry", async () => {
  const run = fixture(await sleepModule(), { revoke: true })
  expect(() => run.restore()).toThrow(ForkError.Lost)
  expect(run.events).toEqual(["stage", "wake-ready"])
  expect(run.dispatcher.isInCriticalSection).toBe(false)
  expect(run.retries).toEqual([])
  expect(run.posted).toEqual([{ type: WorkerMessageType.WAKE_READY, wake }])
})

test("a nested sleep_read never advertises even inside an allowed fatal checkpoint", async () => {
  const module = await sleepModule({ startup: "(drop (call $checkpoint))" })
  const run = fixture(module, { nested: true })
  expect(run.launch().kind).toBe(CompletionKind.EXIT)
  expect(run.events).toEqual([])
})

test("a masked poll takes its saved mask from the granted wake exactly once", async () => {
  const poll = { kind: SleepWaitKind.POLL, endpoints: [wait], previousMask: 0x1234n } as const
  const module = await sleepModule({
    poll: true,
    startup:
      "(drop (call $poll (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 0) (i32.const 8)))",
  })
  const run = fixture(module)
  expect(run.restore({ ...restoreSource(), wait: poll }).kind).toBe(CompletionKind.EXIT)
  expect(run.retries).toMatchObject([{ wait: poll, refused: false, sleepId: wake.sleepId }])
  expect(run.dispatcher.isInCriticalSection).toBe(false)
  const mismatch = fixture(module)
  expect(() => mismatch.restore()).toThrow(ForkError.Closed)
  expect(mismatch.retries).toEqual([])
})

test("a corrupt capture closes its owner turn without publishing guest memory", async () => {
  const module = await sleepModule({
    startup: `
      (drop (call $read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 0)))
      (drop (call $reserve (i32.const 0) (i32.const 65536)))
      (i32.store (i32.const 0) (i32.const 0))
      (global.set $mode (i32.const 3))`,
  })
  const run = fixture(module)
  expect(() => run.launch()).toThrow(ForkError.Capture)
  expect(run.replies).toEqual([EAGAIN])
  expect(run.events).toEqual(["sleep-eligible", "reserve", "finish"])
})
