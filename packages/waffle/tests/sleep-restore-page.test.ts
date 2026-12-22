import { afterEach, expect, test } from "bun:test"
import { NOTIFICATION_STATE_BYTES } from "../browser/notification-relay.js"
import { bindSleepLanes } from "../browser/shared-fs-sleep.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { SleepWaitKind, type SleepJoinKey } from "../core/control/sleep.js"
import { ChargeState } from "../memory/shared-guest.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { markStarted } from "../proc/outcome.js"
import { ProcessErrno } from "../proc/types.js"
import { workerProcessState } from "../proc/worker-client.js"
import type { VfsIdentity } from "../vfs/runtime-bridge.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { sleepHarness } from "./sleep-broker-fixture.js"

useGlobalWorkerRestore(afterEach)

type Harness = ReturnType<typeof sleepHarness>

function request(joinKey: SleepJoinKey, wakeEpoch: number) {
  return {
    type: OwnerPageType.WAKE_REQUEST,
    joinKey,
    wake: { sleepId: joinKey.attemptId, wakeEpoch },
    wait: { kind: SleepWaitKind.READ, endpointId: 5, generation: 1, maxBytes: 12 },
  } as const
}

async function using(run: (h: Harness) => Promise<void>) {
  const h = sleepHarness()
  try {
    await run(h)
  } finally {
    await h.dispose()
  }
}

/** Sleep image `index` and prove its physical exit, so a wake may start at once. */
async function asleep(h: Harness, index: number, sleepId: number) {
  const slept = await h.sleep(index, sleepId)
  await eventually(() => slept.worker.terminated, true)
  h.detaching.resolve()
  slept.worker.completePhysicalExit()
  await eventually(() => h.events.filter((event) => event === "detach").length > 0, true)
  return slept
}

async function hidden(h: Harness, index: number, joinKey: SleepJoinKey, wakeEpoch: number) {
  const message = request(joinKey, wakeEpoch)
  h.images.sleep.receive(message)
  return { ...(await h.posted(index)), wake: message.wake }
}

const fail = (wake: { readonly sleepId: number; readonly wakeEpoch: number }) => ({
  type: WorkerMessageType.WAKE_FAILED,
  wake,
  errno: ProcessErrno.NOMEM,
  message: "no space",
})

/** All images share one notification Worker, a real one here, so its exit follows in its own time. */
const relayGone = (h: Harness) =>
  eventually(
    () =>
      h.ledger
        .snapshot()
        .holders.some(({ declaredBytes }) => declaredBytes === NOTIFICATION_STATE_BYTES),
    false,
  )

const detaches = (h: Harness) => h.events.filter((event) => event === "detach").length

const count = (h: Harness, type: string) =>
  h.controls.filter((message) => message.type === type).length

test("nothing after readiness starts a second attempt, and a late crash reaches the adopted image", () =>
  using(async (h) => {
    await h.launch()
    expect(markStarted(workerProcessState(h.transport).signals.outcome)).toBe(true)
    const { joinKey } = await asleep(h, 0, 71)
    const { worker, wake } = await hidden(h, 1, joinKey, 12)
    worker.deliverMessage({ type: WorkerMessageType.WAKE_READY, wake })
    await eventually(() => count(h, OwnerControlType.WAKE_READY), 1)
    // The owner's commit is still in flight.
    worker.deliverMessage(fail(wake))
    const crash = worker.deliverError("crashed before commit", new Error("crashed before commit"))
    expect(crash.prevented).toBe(true)
    h.images.sleep.receive(request(joinKey, 13))
    expect(h.images.sleep.request(joinKey.pid)).toBe(true)
    expect(count(h, OwnerControlType.WAKE_FAILED)).toBe(0)
    expect(count(h, OwnerControlType.WAKE_REQUEST)).toBe(0)
    expect(h.errors).toEqual([])
    h.images.sleep.receive({ type: OwnerPageType.WAKE_COMMITTED, wake })
    expect(h.images.ownerImageKey(joinKey.pid)).toBe(2)
    expect(h.errors.map(String).join()).toContain("crashed before commit")
    expect(h.guests).toHaveLength(2)
    expect(h.events.filter((event) => event.startsWith("attach"))).toEqual(["attach 12"])
  }))

test("a repeated rejection of the first attempt leaves the second running", () =>
  using(async (h) => {
    await h.launch()
    const { joinKey } = await asleep(h, 0, 72)
    const first = await hidden(h, 1, joinKey, 12)
    first.worker.deliverMessage(fail(first.wake))
    const rejected = { type: OwnerPageType.WAKE_REJECTED, wake: first.wake } as const
    h.images.sleep.receive(rejected)
    await eventually(() => first.worker.terminated, true)
    first.worker.completePhysicalExit()
    h.rollback.resolve()
    const second = await hidden(h, 2, joinKey, 13)
    h.images.sleep.receive(rejected)
    h.images.sleep.receive({ type: OwnerPageType.WAKE_COMMITTED, wake: first.wake })
    second.worker.deliverMessage({ type: WorkerMessageType.WAKE_READY, wake: second.wake })
    h.images.sleep.receive(rejected)
    h.images.sleep.receive({ type: OwnerPageType.WAKE_COMMITTED, wake: second.wake })
    expect(second.worker.terminated).toBe(false)
    expect(h.events).not.toContain("rollback 13")
    expect(h.images.ownerImageKey(joinKey.pid)).toBe(3)
    expect(h.errors).toEqual([])
  }))

test("exposure before the begin ack refuses the attempt and keeps the image", () =>
  using(async (h) => {
    await h.launch()
    const { worker } = await h.posted(0)
    const { pid, generation } = h.transport
    const joinKey = { pid, generation, sourceImageKey: h.images.ownerImageKey(pid)!, attemptId: 5 }
    h.images.sleep.receive({ type: OwnerPageType.SLEEP_BEGIN, joinKey })
    h.images.sleep.expose()
    await eventually(() => h.controls.length, 2)
    expect(h.controls).toEqual([
      { type: OwnerControlType.SLEEP_DISABLE },
      { type: OwnerControlType.SLEEP_BEGIN_ACK, joinKey, ok: false },
    ])
    expect(worker.terminated).toBe(false)
    expect(h.images.ownerImageKey(pid)).toBe(joinKey.sourceImageKey)
    expect(h.errors).toEqual([])
  }))

const isDebt = ({ state }: { readonly state: ChargeState }) => state === ChargeState.Debt

/** Record the filesystem half of a teardown the shared fixture only expects to succeed. */
function recordLane(h: Harness): boolean[] {
  const { filesystem } = h.transport.data as { filesystem: VfsIdentity }
  const detached: boolean[] = []
  bindSleepLanes(filesystem, {
    async detach(_identity, unmapped) {
      detached.push(unmapped)
      const { contextKey, ownerEpoch, caller } = filesystem
      return { contextKey, ownerEpoch, caller, expectedIncarnation: 9n }
    },
    async attach() {
      throw new Error("An unproven image must never attach a successor")
    },
  })
  return detached
}

test("an unproven sleeping Worker keeps its buffers as debt and never gets a successor", () =>
  using(async (h) => {
    const detached = recordLane(h)
    await h.launch()
    const { worker } = await h.posted(0)
    const controls = h.ledger.snapshot().holders.filter(({ label }) => label === "control")
    worker.terminate = () => {
      throw new Error("terminate refused")
    }
    const { joinKey } = await h.sleep(0, 81)
    await eventually(() => h.errors.length > 0, true)
    expect(h.errors.map(String).join()).toContain("terminate refused")
    expect(detached).toEqual([false])
    const settled = h.ledger.snapshot()
    const debt = settled.holders.filter(isDebt)
    const total = (sizes: number, { declaredBytes }: { readonly declaredBytes: number }) =>
      sizes + declaredBytes
    expect(debt.filter(({ label }) => label === "control").reduce(total, 0)).toBe(
      controls.reduce(total, 0),
    )
    h.images.sleep.receive(request(joinKey, 12))
    await eventually(() => count(h, OwnerControlType.WAKE_FAILED), 1)
    expect(h.guests).toHaveLength(1)
    expect(settled.debtBytes).toBeGreaterThan(0)
    expect(h.ledger.snapshot().debtBytes).toBe(settled.debtBytes)
  }))

test("two sleeps return the same bytes, and neither wake counts an image twice", () =>
  using(async (h) => {
    const totals = () => {
      const { reservedBytes, availableBytes, awaitingReleaseBytes, debtBytes } = h.ledger.snapshot()
      return { reservedBytes, availableBytes, awaitingReleaseBytes, debtBytes }
    }
    await h.launch()
    await h.posted(0)
    const awake = totals()
    const { joinKey } = await asleep(h, 0, 91)
    await relayGone(h)
    const dormant = totals()
    expect(dormant.reservedBytes).toBeLessThan(awake.reservedBytes)
    const { worker, wake } = await hidden(h, 1, joinKey, 12)
    expect(totals()).toEqual(awake)
    worker.deliverMessage({ type: WorkerMessageType.WAKE_READY, wake })
    h.images.sleep.receive({ type: OwnerPageType.WAKE_COMMITTED, wake })
    expect(totals()).toEqual(awake)
    const again = await h.sleep(1, 92)
    await eventually(() => again.worker.terminated, true)
    expect(totals()).toEqual(awake)
    again.worker.completePhysicalExit()
    await eventually(() => detaches(h), 2)
    await eventually(() => totals().reservedBytes, dormant.reservedBytes)
    expect(totals()).toEqual(dormant)
    expect(awake).toMatchObject({ awaitingReleaseBytes: 0, debtBytes: 0 })
    expect(dormant).toMatchObject({ awaitingReleaseBytes: 0, debtBytes: 0 })
  }))
