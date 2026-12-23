import { afterEach, expect, spyOn, test } from "bun:test"
import { MainImageAdmissionGate } from "../browser/process-broker/sleep/admission.js"
import { CapturedMemoryKind, type CapturedImage } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { SleepWaitKind, type SleepJoinKey } from "../core/control/sleep.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { ProcessErrno, ProcessExitKind, Signal } from "../proc/types.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { activeData, capture, sleepHarness } from "./sleep-broker-fixture.js"

useGlobalWorkerRestore(afterEach)

type Harness = ReturnType<typeof sleepHarness>

const killed = { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL, status: 137 } as const
const SLEEP_ID = 81

function request(joinKey: SleepJoinKey, wakeEpoch: number) {
  return {
    type: OwnerPageType.WAKE_REQUEST,
    joinKey,
    wake: { sleepId: joinKey.attemptId, wakeEpoch },
    wait: { kind: SleepWaitKind.READ, endpointId: 5, generation: 1, maxBytes: 12 },
  } as const
}

async function withHarness(run: (h: Harness) => Promise<void>) {
  const h = sleepHarness()
  try {
    await run(h)
  } finally {
    await h.dispose()
  }
}

/** Puts the first image to sleep with every later page-side fence already open. */
async function asleep(h: Harness) {
  const slept = await h.sleep(0, SLEEP_ID)
  h.detaching.resolve()
  h.rollback.resolve()
  h.exit.resolve()
  slept.worker.completePhysicalExit()
  await eventually(() => h.events.includes("detach"), true)
  return slept
}

const requests = (h: Harness) =>
  h.controls.filter(({ type }) => type === OwnerControlType.WAKE_REQUEST).length

function retries() {
  const { waitForRetry } = MainImageAdmissionGate.prototype
  const entered = Promise.withResolvers<void>()
  const spy = spyOn(MainImageAdmissionGate.prototype, "waitForRetry").mockImplementation(function (
    this: MainImageAdmissionGate,
    ...args
  ) {
    entered.resolve()
    return waitForRetry.apply(this, args)
  })
  return {
    entered: entered.promise,
    counts: () => spy.mock.calls.map(([, failures]) => failures),
    epochs: () => new Set(spy.mock.calls.map(([epoch]) => epoch)).size,
    latest: () => spy.mock.results.at(-1)!.value as Promise<void>,
    restore: () => spy.mockRestore(),
  }
}

test("a wake that keeps failing after its Worker started backs off and its own teardown is no progress", async () => {
  const backoff = retries()
  try {
    await withHarness(async (h) => {
      await h.launch()
      const { joinKey, snapshot } = await asleep(h)
      const failures = [0, 1, 2]
      for (const failure of failures) {
        const message = request(joinKey, failure + 1)
        h.images.sleep.receive(message)
        const { worker } = await h.posted(failure + 1)
        worker.deliverMessage({
          type: WorkerMessageType.WAKE_FAILED,
          wake: message.wake,
          errno: ProcessErrno.NOMEM,
          message: "instantiate",
        })
        h.images.sleep.receive({ type: OwnerPageType.WAKE_REJECTED, wake: message.wake })
        await eventually(() => worker.terminated, true)
        worker.completePhysicalExit()
        await eventually(() => requests(h), failure + 1)
      }
      expect(backoff.counts()).toEqual(failures)
      expect(backoff.epochs()).toBe(1)
      expect(snapshot.memory).toBeDefined()
      expect(h.errors).toEqual([])
    })
  } finally {
    backoff.restore()
  }
}, 30_000)

test("a snapshot copy that runs out of memory once is retried without any other process exiting", async () => {
  class RefusedOnce extends ArrayBuffer {
    refusals = 0
    override slice(begin?: number, end?: number): ArrayBuffer {
      if (this.refusals++ === 0) throw new RangeError("Array buffer allocation failed")
      return super.slice(begin, end)
    }
  }
  const backoff = retries()
  try {
    await withHarness(async (h) => {
      await h.launch()
      const { joinKey, snapshot } = await asleep(h)
      const memory = snapshot.memory!
      if (memory.kind !== CapturedMemoryKind.DENSE) throw new Error("Expected a dense capture")
      const data = new RefusedOnce(memory.data.byteLength)
      new Uint8Array(data).set(new Uint8Array(memory.data))
      snapshot.memory = { ...memory, data }
      const first = request(joinKey, 1)
      h.images.sleep.receive(first)
      await eventually(() => h.controls.at(-1)?.type, OwnerControlType.WAKE_FAILED)
      expect(h.controls.at(-1)).toMatchObject({ errno: ProcessErrno.NOMEM, wake: first.wake })
      expect(h.guests).toHaveLength(1)
      h.images.sleep.receive({ type: OwnerPageType.WAKE_REJECTED, wake: first.wake })
      await eventually(() => requests(h), 1)
      expect(backoff.counts()).toEqual([0])
      const second = request(joinKey, 2)
      h.images.sleep.receive(second)
      const { worker, bootstrap } = await h.posted(1)
      expect(data.refusals).toBe(2)
      expect(bootstrap.continuation!.restore!.snapshot.memory!.data.byteLength).toBe(
        data.byteLength,
      )
      expect(bootstrap.continuation!.restore!.activeData).toEqual(activeData)
      worker.deliverMessage({ type: WorkerMessageType.WAKE_READY, wake: second.wake })
      h.images.sleep.receive({ type: OwnerPageType.WAKE_COMMITTED, wake: second.wake })
      expect(h.images.ownerImageKey(joinKey.pid)).toBeDefined()
      expect(h.errors).toEqual([])
    })
  } finally {
    backoff.restore()
  }
}, 30_000)

async function begin(h: Harness): Promise<SleepJoinKey> {
  await h.posted(0)
  const { pid, generation } = h.transport
  const sourceImageKey = h.images.ownerImageKey(pid)!
  const joinKey = { pid, generation, sourceImageKey, attemptId: SLEEP_ID }
  h.images.sleep.receive({ type: OwnerPageType.SLEEP_BEGIN, joinKey })
  await eventually(() => h.controls.length, 1)
  return joinKey
}

function deliver(h: Harness, joinKey: SleepJoinKey, snapshot: CapturedImage) {
  h.guests[0]!.deliverMessage({ type: WorkerMessageType.SLEEP_CAPTURE, joinKey, snapshot })
}

for (const stored of [false, true]) {
  const point = stored ? "after" : "before"
  test(`a process killed ${point} its capture is stored never becomes a sleeper`, () =>
    withHarness(async (h) => {
      const handle = await h.launch()
      const joinKey = await begin(h)
      if (stored) {
        deliver(h, joinKey, capture(SLEEP_ID))
        await eventually(() => h.controls.length, 2)
      }
      const settled = h.controls.length
      const stopping = handle.terminate()
      deliver(h, joinKey, capture(SLEEP_ID))
      h.images.sleep.receive({ type: OwnerPageType.SLEEP_COMMITTED, joinKey, sleepId: SLEEP_ID })
      expect(h.images.sleep.has(joinKey.pid)).toBe(false)
      h.guests[0]!.completePhysicalExit()
      h.exit.resolve()
      await stopping
      expect(h.controls).toHaveLength(settled)
      expect(h.images.sleep.has(joinKey.pid)).toBe(false)
      expect(h.errors).toEqual([])
    }))
}

test("death during teardown leaves the filesystem context until the old Worker is gone", () =>
  withHarness(async (h) => {
    await h.launch()
    const { worker, joinKey, snapshot } = await h.sleep(0, SLEEP_ID)
    h.images.sleep.receive({ type: OwnerPageType.SLEEP_TERMINATED, joinKey, outcome: killed })
    expect(h.events).toContain(`signal ${Signal.SIGKILL}`)
    expect(snapshot.memory).toBeUndefined()
    await eventually(() => worker.terminated, true)
    worker.completePhysicalExit()
    await eventually(() => h.events.includes("detach"), true)
    expect(h.events).not.toContain("exit")
    h.detaching.resolve()
    await eventually(() => h.events.includes("exit"), true)
    expect(h.events).not.toContain("collect")
    h.exit.resolve()
    await eventually(() => h.events.includes("collect"), true)
    expect(h.errors).toEqual([])
  }))

test("a sleeper whose old Worker refuses to stop still ends, and only its stop fails", () =>
  withHarness(async (h) => {
    await h.launch()
    const refusal = new Error("Worker refused to stop")
    h.guests[0]!.terminate = () => {
      throw refusal
    }
    const { joinKey } = await h.sleep(0, SLEEP_ID)
    await eventually(() => h.errors.length > 0, true)
    h.exit.resolve()
    await h.images.quiesceFinal(joinKey.pid)
    expect(h.events.slice(-3)).toEqual(["abandon", "exit", "collect"])
    h.errors.length = 0
    const stop = h.images.stopFor(joinKey.pid)!
    await expect(stop).rejects.toThrow()
    // The page learns why, so that its disposal can say it.
    expect(h.errors).toEqual([await stop.catch((error: unknown) => error)])
    expect(h.events).not.toContain("finalized")
  }))

test("death after a wake reported ready ignores the late grant and joins the hidden Worker first", () =>
  withHarness(async (h) => {
    await h.launch()
    const { joinKey } = await h.sleep(0, SLEEP_ID)
    h.detaching.resolve()
    h.guests[0]!.completePhysicalExit()
    const message = request(joinKey, 7)
    h.images.sleep.receive(message)
    const hidden = await h.posted(1)
    hidden.worker.deliverMessage({ type: WorkerMessageType.WAKE_READY, wake: message.wake })
    hidden.worker.deliverMessage({ type: WorkerMessageType.PHASE, name: "early" })
    h.images.sleep.receive({ type: OwnerPageType.SLEEP_TERMINATED, joinKey, outcome: killed })
    h.images.sleep.receive({ type: OwnerPageType.WAKE_COMMITTED, wake: message.wake })
    expect(h.images.ownerImageKey(joinKey.pid)).toBeUndefined()
    await eventually(() => hidden.worker.terminated, true)
    expect(h.events).not.toContain("rollback 7")
    hidden.worker.completePhysicalExit()
    await eventually(() => h.events.includes("rollback 7"), true)
    expect(h.events).not.toContain("exit")
    h.rollback.resolve()
    await eventually(() => h.events.includes("exit"), true)
    h.exit.resolve()
    await eventually(() => h.events.includes("collect"), true)
    expect(h.events).not.toContain("replayed")
    expect(h.errors).toEqual([])
  }))

test("death during backoff cancels the pending retry", async () => {
  const backoff = retries()
  try {
    await withHarness(async (h) => {
      await h.launch()
      const { joinKey } = await asleep(h)
      const message = request(joinKey, 1)
      h.images.sleep.receive(message)
      const { worker } = await h.posted(1)
      worker.deliverMessage({
        type: WorkerMessageType.WAKE_FAILED,
        wake: message.wake,
        errno: ProcessErrno.NOMEM,
        message: "instantiate",
      })
      h.images.sleep.receive({ type: OwnerPageType.WAKE_REJECTED, wake: message.wake })
      await eventually(() => worker.terminated, true)
      worker.completePhysicalExit()
      await backoff.entered
      h.images.sleep.receive({ type: OwnerPageType.SLEEP_TERMINATED, joinKey, outcome: killed })
      await expect(backoff.latest()).rejects.toThrow()
      await eventually(() => h.events.includes("collect"), true)
      expect(requests(h)).toBe(0)
      expect(h.guests).toHaveLength(2)
      expect(h.errors).toEqual([])
    })
  } finally {
    backoff.restore()
  }
}, 30_000)
