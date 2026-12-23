import { afterEach, expect, test } from "bun:test"
import { RestoreKind } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { SLEEP_CONTROL_BYTES, SleepWaitKind, type SleepJoinKey } from "../core/control/sleep.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { ProcessExitKind, ProcessErrno, Signal } from "../proc/types.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { sleepHarness } from "./sleep-broker-fixture.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

useGlobalWorkerRestore(afterEach)

function request(joinKey: SleepJoinKey, wakeEpoch: number) {
  return {
    type: OwnerPageType.WAKE_REQUEST,
    joinKey,
    wake: { sleepId: joinKey.attemptId, wakeEpoch },
    wait: { kind: SleepWaitKind.READ, endpointId: 5, generation: 1, maxBytes: 12 },
  } as const
}

test("immediate wake, rejected attempt and retry each wait for physical stop and VFS detach", async () => {
  const h = sleepHarness()
  try {
    const handle = await h.launch()
    const first = await h.posted(0)
    expect(first.bootstrap.sleepControl?.byteLength).toBe(SLEEP_CONTROL_BYTES)
    expect(first.bootstrap.idleSleepTimeoutMs).toBe(543)
    const { worker, joinKey, snapshot } = await h.sleep(0, 71)
    expect(h.controls.map((message) => message.type)).not.toContain(OwnerControlType.WAKE_REQUEST)
    const wake = request(joinKey, 12)
    h.images.sleep.receive(wake)
    await eventually(() => worker.terminated, true)
    expect(h.events).not.toContain("detach")
    worker.completePhysicalExit()
    await eventually(() => h.events.includes("detach"), true)
    expect(h.guests).toHaveLength(1)
    expect(h.events).toContain("stopped 1 true")
    h.detaching.resolve()
    const failed = await h.posted(1)
    expect(h.events).toContain("hidden 12")
    expect(h.images.ownerImageKey(joinKey.pid)).toBeUndefined()
    const source = failed.bootstrap.continuation!.restore!
    expect(source.kind).toBe(RestoreKind.SLEEP)
    expect(source.snapshot.memory!.data).not.toBe(snapshot.memory!.data)
    structuredClone(source.snapshot, { transfer: [source.snapshot.memory!.data] })
    failed.worker.deliverMessage({
      type: WorkerMessageType.WAKE_FAILED,
      wake: wake.wake,
      errno: ProcessErrno.NOMEM,
      message: "no space",
    })
    expect(h.controls.at(-1)).toMatchObject({
      type: OwnerControlType.WAKE_FAILED,
      errno: ProcessErrno.NOMEM,
    })
    h.images.sleep.receive({ type: OwnerPageType.WAKE_REJECTED, wake: wake.wake })
    const next = request(joinKey, 13)
    h.images.sleep.receive(next)
    await eventually(() => failed.worker.terminated, true)
    expect(h.events).not.toContain("rollback 12")
    failed.worker.completePhysicalExit()
    await eventually(() => h.events.includes("rollback 12"), true)
    expect(h.events).not.toContain("attach 13")
    h.rollback.resolve()
    const resumed = await h.posted(2)
    expect(h.events.filter((event) => event === "connect")).toHaveLength(3)
    expect(resumed.bootstrap.runtimeProcess?.bindings).toEqual([])
    expect(resumed.bootstrap.runtimeProcess?.exactDescriptors).toBe(true)
    expect(resumed.bootstrap.sleepControl).not.toBe(first.bootstrap.sleepControl)
    expect(resumed.bootstrap.continuation!.restore!.snapshot).toEqual(snapshot)
    resumed.worker.deliverMessage({ type: WorkerMessageType.WAKE_READY, wake: next.wake })
    resumed.worker.deliverMessage({ type: WorkerMessageType.PHASE, name: "early" })
    h.images.sleep.receive({ type: OwnerPageType.WAKE_COMMITTED, wake: wake.wake })
    expect(h.events).not.toContain("replayed")
    expect(snapshot.memory).toBeDefined()
    h.images.sleep.receive({ type: OwnerPageType.WAKE_COMMITTED, wake: next.wake })
    expect(h.events).toContain("replayed")
    expect(h.images.ownerImageKey(joinKey.pid)).toBe(3)
    expect(snapshot.memory).toBeUndefined()
    expect(h.revokers).toHaveLength(3)
    const second = await h.sleep(2, 72)
    second.worker.completePhysicalExit()
    h.images.sleep.receive({
      type: OwnerPageType.SLEEP_TERMINATED,
      joinKey: second.joinKey,
      outcome: { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL, status: 137 },
    })
    const retiring = handle.terminate()
    await eventually(() => h.events.includes("exit"), true)
    expect(h.events).not.toContain("finalized")
    h.exit.resolve()
    await retiring
    expect(h.events.slice(-2)).toEqual(["collect", "finalized"])
    expect(h.events).not.toContain("quiesce")
    expect(h.events).not.toContain("revoke")
    expect(h.errors).toEqual([])
    expect(h.images.has(joinKey.pid)).toBe(false)
  } finally {
    await h.dispose()
  }
}, 30000)

test("registration OOM gives the Worker back and rolls back the attachment before retry", async () => {
  const h = sleepHarness(true)
  try {
    await h.launch()
    const { worker, joinKey, snapshot } = await h.sleep(0, 61)
    const message = request(joinKey, 33)
    h.detaching.resolve()
    worker.completePhysicalExit()
    h.images.sleep.receive(message)
    await eventually(() => h.controls.at(-1)?.type, OwnerControlType.WAKE_FAILED)
    expect(h.controls.at(-1)).toMatchObject({ errno: ProcessErrno.NOMEM })
    h.images.sleep.receive({ type: OwnerPageType.WAKE_REJECTED, wake: message.wake })
    await eventually(() => h.events.includes("rollback 33"), true)
    expect(h.guests).toHaveLength(2)
    // Nothing reached the Worker, and the retry does not wait for it to leave.
    expect(h.guests[1]).toMatchObject({ posted: [], terminated: true, exited: false })
    expect(snapshot.memory).toBeDefined()
    expect(h.controls.at(-1)?.type).toBe(OwnerControlType.WAKE_FAILED)
    h.rollback.resolve()
    await eventually(() => h.controls.at(-1)?.type, OwnerControlType.WAKE_REQUEST)
    expect(h.ledger.snapshot().debtBytes).toBe(0)
    expect(
      h.ledger.snapshot().holders.some((holder) => holder.declaredBytes === SLEEP_CONTROL_BYTES),
    ).toBe(false)
    expect(h.errors).toEqual([])
  } finally {
    await h.dispose()
  }
}, 30000)

test("handout wakes a dormant image, disclosure never returns its detached transport, disposal joins hidden stop", async () => {
  const h = sleepHarness()
  try {
    await h.launch()
    const { worker, joinKey, snapshot } = await h.sleep(0, 69)
    h.images.sleep.expose()
    h.images.exposeAllThreadParks()
    expect(h.controls.slice(-2)).toEqual([
      { type: OwnerControlType.SLEEP_DISABLE },
      { type: OwnerControlType.WAKE_REQUEST, sleepId: 69 },
    ])
    expect(h.images.handOut(joinKey.pid)).toBeUndefined()
    h.detaching.resolve()
    worker.completePhysicalExit()
    const message = request(joinKey, 42)
    h.images.sleep.receive(message)
    const attempt = await h.posted(1)
    expect(attempt.bootstrap.sleepControl).toBeDefined()
    const disposing = h.images.sleep.dispose()
    await eventually(() => attempt.worker.terminated, true)
    expect(h.events).not.toContain("exit")
    attempt.worker.completePhysicalExit()
    await eventually(() => h.events.includes("rollback 42"), true)
    expect(h.events).not.toContain("exit")
    h.rollback.resolve()
    h.exit.resolve()
    await disposing
    expect(snapshot.memory).toBeUndefined()
    expect(h.events.filter((event) => event === "exit")).toHaveLength(1)
    expect(h.errors).toEqual([])
  } finally {
    await h.dispose()
  }
}, 30000)

test("process exposure between capture and commit requests a single wake", async () => {
  const h = sleepHarness()
  try {
    await h.launch()
    const sleepId = 92
    await h.sleep(0, sleepId, () => h.images.sleep.expose())
    expect(h.controls.slice(2)).toEqual([
      { type: OwnerControlType.SLEEP_DISABLE },
      { type: OwnerControlType.WAKE_REQUEST, sleepId },
    ])
  } finally {
    await h.dispose()
  }
})
