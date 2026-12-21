import { afterEach, expect, test } from "bun:test"
import { NET_LANE_BYTES } from "../browser/net/socket-lane-layout.js"
import { NOTIFICATION_STATE_BYTES } from "../browser/notification-relay.js"
import { COMPANION_TRANSFER_BYTES } from "../core/control/companion-transfer.js"
import { SLEEP_CONTROL_BYTES } from "../core/control/sleep.js"
import { PARK_LANE_BYTES } from "../core/control/park-lane.js"
import { ChargeState } from "../memory/shared-guest.js"
import { EXEC_COMPLETION_BYTES } from "../proc/exec.js"
import { OwnerPageType } from "../proc/owner/message-types.js"
import { bounded } from "../testing/page-runner/driver.js"
import { VFS_LANE_BYTES, VFS_SLOT_TABLE_BYTES } from "../vfs/runtime-bridge.js"
import { collectGarbage } from "./collect-garbage.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { Ask, WINDOW } from "./sleep-restore-guest.js"
import { withRestoreShell, type RestoreShell } from "./sleep-restore-shell.js"

useGlobalWorkerRestore(afterEach)

const TEST_MS = 120_000
const WINDOW_REPLY = WINDOW.rows + WINDOW.cols * 0x1_0000
/** The guest opened two terminal ends itself; each opener's flags word stays charged for good. */
const OPENER_FLAGS_BYTES = 8
/** The page-owned words of one image: memory sample, claim and exec completion. */
const IMAGE_CONTROL_BYTES = 8 + 4 + EXEC_COMPLETION_BYTES

type Snapshot = ReturnType<RestoreShell["ledger"]["snapshot"]>
type Holder = Snapshot["holders"][number]

const total = (holders: readonly Holder[]) =>
  holders.reduce((sum, { declaredBytes }) => sum + declaredBytes, 0)
const inState = ({ holders }: Snapshot, state: ChargeState) =>
  holders.filter((holder) => holder.state === state)
/** Private memory is listed but never charged on this platform. */
const charged = ({ holders }: Snapshot) => holders.filter(({ label }) => label !== "guest-memory")
/** Buffers the page made for its images, without the guest's own quota. */
const buffers = (snapshot: Snapshot) =>
  charged(snapshot).filter(({ label }) => label !== "guest-control")

/** Every charged byte has one holder, and refunded bytes are in none of the charged totals. */
function read({ ledger }: RestoreShell): Snapshot {
  const snapshot = ledger.snapshot()
  expect(snapshot.reservedBytes).toBe(total(charged(snapshot)))
  expect(snapshot.availableBytes).toBe(snapshot.budgetBytes! - snapshot.reservedBytes)
  expect(snapshot.awaitingReleaseBytes).toBe(
    total(inState(snapshot, ChargeState.AwaitingCollection)),
  )
  return snapshot
}

const chargedOf = (snapshot: Snapshot, size: number) =>
  buffers(snapshot).filter(({ declaredBytes }) => declaredBytes === size).length

/** The built-in notification Worker proves its own exit, after the image's. */
async function dormant(shell: RestoreShell): Promise<Snapshot> {
  await shell.asleep()
  await eventually(() => chargedOf(read(shell), NOTIFICATION_STATE_BYTES), 0)
  return read(shell)
}

test(
  "each sleep refunds one image and its socket lane, and each wake charges one again",
  () =>
    withRestoreShell(
      async (shell, receipts) => {
        const awake = read(shell)
        const first = await dormant(shell)
        const refund = total(buffers(awake)) - total(buffers(first))
        expect(refund).toBeGreaterThanOrEqual(
          NET_LANE_BYTES +
            IMAGE_CONTROL_BYTES +
            PARK_LANE_BYTES +
            SLEEP_CONTROL_BYTES +
            NOTIFICATION_STATE_BYTES,
        )
        // Refunded bytes await collection outside the budget; nothing charged awaits a receipt.
        expect(first.uncollectedBytes - awake.uncollectedBytes).toBe(refund)
        expect(inState(first, ChargeState.AwaitingCollection)).toEqual([])
        const pooled = inState(first, ChargeState.Idle)
          .filter(({ label }) => label.startsWith("filesystem-"))
          .map(({ declaredBytes }) => declaredBytes)
        expect(pooled.toSorted((a, b) => a - b)).toEqual(
          [VFS_LANE_BYTES, VFS_SLOT_TABLE_BYTES].toSorted((a, b) => a - b),
        )
        expect(first.debtBytes).toBe(OPENER_FLAGS_BYTES)

        expect(await shell.ask(Ask.WINDOW)).toBe(WINDOW_REPLY)
        const woken = read(shell)
        expect(total(buffers(woken))).toBe(total(buffers(awake)))
        expect(woken.reservedBytes).toBe(awake.reservedBytes + OPENER_FLAGS_BYTES)

        const second = await dormant(shell)
        expect(second.reservedBytes).toBe(first.reservedBytes)
        expect(second.uncollectedBytes - first.uncollectedBytes).toBe(refund)
        // Neither the relayed terminals nor the retired image left another byte behind.
        expect(second.debtBytes).toBe(OPENER_FLAGS_BYTES)
        receipts()
        expect(shell.ledger.snapshot().uncollectedBytes).toBe(0)
      },
      { sockets: true },
    ),
  TEST_MS,
)

test(
  "a companion transfer is charged while the image runs and refunded once when it sleeps",
  () =>
    withRestoreShell(
      async (shell) => {
        const awake = read(shell)
        const first = await dormant(shell)
        const refund = total(buffers(awake)) - total(buffers(first))
        expect(refund).toBeGreaterThanOrEqual(COMPANION_TRANSFER_BYTES)
        expect(first.uncollectedBytes - awake.uncollectedBytes).toBe(refund)
        expect(await shell.ask(Ask.WINDOW)).toBe(WINDOW_REPLY)
        // The page keeps the companion now, so the replacement needs no transfer.
        expect(total(buffers(awake)) - total(buffers(read(shell)))).toBe(COMPANION_TRANSFER_BYTES)
        const second = await dormant(shell)
        expect(second.reservedBytes).toBe(first.reservedBytes)
        expect(second.debtBytes).toBe(OPENER_FLAGS_BYTES)
      },
      { companion: true },
    ),
  TEST_MS,
)

/** The controls of one woken image, by size, which a handout must keep charged. */
const EXPOSED = [
  PARK_LANE_BYTES,
  SLEEP_CONTROL_BYTES,
  NOTIFICATION_STATE_BYTES,
  EXEC_COMPLETION_BYTES,
  NET_LANE_BYTES,
]

/** Exit the exposed image: proof of its stop refunds nothing, and its receipts refund it once. */
async function exitExposed(shell: RestoreShell, dormantBefore: Snapshot, receipts: () => number) {
  shell.send(Ask.QUIT)
  expect((await bounded(shell.command.result, 30_000, "exit")).exit).toMatchObject({ code: 7 })
  await eventually(() => shell.wire.images.size, 0)
  // The page hears of the exit in a later turn than this listener.
  await Bun.sleep(20)
  const stopped = read(shell)
  for (const size of EXPOSED)
    expect(chargedOf(stopped, size)).toBe(chargedOf(dormantBefore, size) + 1)
  receipts()
  const left = () => EXPOSED.filter((size) => chargedOf(read(shell), size) > 0).length
  await eventually(left, 0)
}

test(
  "finished pipe buffers await collection inside the budget, apart from refunded bytes",
  () =>
    withRestoreShell(
      async (shell, receipts) => {
        const awake = read(shell)
        const first = await dormant(shell)
        const waiting = inState(first, ChargeState.AwaitingCollection)
        expect(waiting.map(({ label }) => label)).toEqual(Array(5).fill("guest-control"))
        expect(first.awaitingReleaseBytes).toBeGreaterThan(0)
        expect(first.uncollectedBytes - awake.uncollectedBytes).toBe(
          total(buffers(awake)) - total(buffers(first)),
        )
        expect(await shell.ask(Ask.WINDOW)).toBe(WINDOW_REPLY)
        const second = await dormant(shell)
        expect(second.awaitingReleaseBytes).toBe(first.awaitingReleaseBytes)
        expect(second.reservedBytes).toBe(first.reservedBytes)
        receipts()
        const collected = read(shell)
        expect(collected).toMatchObject({ awaitingReleaseBytes: 0, uncollectedBytes: 0 })
      },
      { pipe: true },
    ),
  TEST_MS,
)

test(
  "processes() during sleep wakes the guest, whose buffers then wait for their receipts",
  () =>
    withRestoreShell(
      async (shell, receipts) => {
        const before = await dormant(shell)
        await shell.runtime.processes()
        await eventually(() => shell.wire.count(OwnerPageType.WAKE_COMMITTED), 1)
        expect(await shell.ask(Ask.WINDOW)).toBe(WINDOW_REPLY)
        await exitExposed(shell, before, receipts)
        expect(shell.wire.count(OwnerPageType.SLEEP_BEGIN)).toBe(1)
      },
      { sockets: true },
    ),
  TEST_MS,
)

test(
  "processes() while the replacement is still hidden exposes that replacement",
  () =>
    withRestoreShell(
      async (shell, receipts) => {
        const replayed = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const before = await dormant(shell)
        shell.wire.onReady = () => {
          replayed.resolve()
          return release.promise
        }
        shell.send(Ask.WINDOW)
        await bounded(replayed.promise, 30_000, "hidden image")
        await shell.runtime.processes()
        expect(shell.wire.count(OwnerPageType.WAKE_COMMITTED)).toBe(0)
        release.resolve()
        expect(await shell.reply(Ask.WINDOW)).toBe(WINDOW_REPLY)
        expect(shell.wire.restores).toHaveLength(1)
        await exitExposed(shell, before, receipts)
      },
      { sockets: true },
    ),
  TEST_MS,
)

test(
  "a custom notification Worker keeps its state word charged past the sleep until its receipt",
  () =>
    withRestoreShell(
      async (shell, receipts) => {
        const words = () => chargedOf(read(shell), NOTIFICATION_STATE_BYTES)
        for (const images of [1, 2]) {
          await shell.asleep()
          expect(words()).toBe(images)
          expect(await shell.ask(Ask.WINDOW)).toBe(WINDOW_REPLY)
          expect(words()).toBe(images + 1)
        }
        await shell.asleep()
        receipts()
        await eventually(words, 0)
      },
      {
        runtime: {
          workers: {
            notification: () =>
              new Worker(new URL("../browser/notification-worker.ts", import.meta.url), {
                name: "waffle-notify",
              }),
          },
        },
      },
    ),
  TEST_MS,
)

const reachable = (views: readonly WeakRef<SharedArrayBuffer>[]) =>
  views.filter((view) => view.deref() !== undefined).length

test(
  "a sleeping process leaves none of its image's unpooled buffers reachable from the page",
  () =>
    withRestoreShell(
      async (shell) => {
        const views: WeakRef<SharedArrayBuffer>[] = []
        const watch = (buffer: SharedArrayBuffer | undefined) => {
          if (!buffer) throw new Error("bootstrap lacks a watched buffer")
          views.push(new WeakRef(buffer))
        }
        await dormant(shell)
        shell.wire.onBootstrap = ({ parkLane, sleepControl, execCompletion, socketLane }) => {
          for (const buffer of [parkLane, sleepControl, execCompletion, socketLane?.lane])
            watch(buffer)
        }
        expect(await shell.ask(Ask.WINDOW)).toBe(WINDOW_REPLY)
        shell.wire.onBootstrap = undefined
        expect(reachable(views)).toBe(4)
        await dormant(shell)
        await collectGarbage(() => reachable(views) === 0)
        expect(reachable(views)).toBe(0)
      },
      { sockets: true },
    ),
  TEST_MS,
)
