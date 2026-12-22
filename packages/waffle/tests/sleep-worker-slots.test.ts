import { afterEach, expect, test } from "bun:test"
import { OwnerPageType } from "../proc/owner/message-types.js"
import { ProcessExitKind, Signal } from "../proc/types.js"
import { RuntimeQuotaHarness, type TrackedRealWorker } from "./fixtures/main-spare-harness.js"
import { notificationGuest } from "./fixtures/notification-guest.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { Ask } from "./sleep-restore-guest.js"
import { withRestoreShell, type RestoreShell } from "./sleep-restore-shell.js"

// A sleeping program has no Worker and no notification relay. These tests take away the slot or the
// relay that it needs next, and kill it while it waits.

useGlobalWorkerRestore(afterEach)

const TEST_MS = 120_000
const NOTIFY = "waffle-notify"
const PREVIEW1 = "waffle-preview1"
/** Longer than `IDLE_THREAD_WORKER_MS`, after which a spare Worker stops. */
const SPARE_EXPIRED_MS = 60_000

const isRelay = ({ name }: TrackedRealWorker) => name === NOTIFY

async function withSlots(
  run: (shell: RestoreShell, slots: RuntimeQuotaHarness) => Promise<void>,
  preload = false,
): Promise<void> {
  const slots = new RuntimeQuotaHarness()
  const errors: unknown[] = []
  await withRestoreShell(
    async (shell) => {
      try {
        await run(shell, slots)
      } finally {
        slots.releaseAll()
      }
    },
    { quota: slots, preload, onError: (error) => errors.push(error) },
  )
  expect(errors).toEqual([])
}

/** Runs `interfere` before the relay gets the next drop. */
function atNextDrop(slots: RuntimeQuotaHarness, interfere: (relay: TrackedRealWorker) => void) {
  slots.onPost = (entry, message) => {
    if (!isRelay(entry) || typeof message !== "object" || !message || !("drop" in message)) return
    slots.onPost = undefined
    interfere(entry)
  }
}

test(
  "a program wakes once the relay it stopped has left its Worker slot",
  () =>
    withSlots(async (shell, slots) => {
      slots.holdTerminated = isRelay
      await shell.asleep()
      slots.slotCap = 2
      shell.send(Ask.FILE)
      await eventually(() => shell.wire.count(OwnerPageType.WAKE_REJECTED) > 0, true)
      expect(slots.quotaErrors).not.toEqual([])
      slots.releaseAll()
      expect(await shell.reply(Ask.FILE)).toBe(1)
    }),
  TEST_MS,
)

test(
  "a kill ends a wake that waits for a Worker that never leaves",
  () =>
    withSlots(async (shell, slots) => {
      slots.holdTerminated = (entry) => entry.isMainSpare()
      await shell.asleep()
      shell.advance(SPARE_EXPIRED_MS)
      const spare = slots.spares().at(-1)!
      expect(spare).toMatchObject({ terminated: true, exited: false })
      // One slot is left, and the program's relay takes it.
      slots.slotCap = slots.liveCountedSlots + 1
      shell.send(Ask.FILE)
      await eventually(() => slots.quotaErrors.length, 1)
      expect(slots.quotaErrors).toEqual([PREVIEW1])
      void shell.command.kill()
      expect((await shell.command.result).exit).toMatchObject({
        kind: ProcessExitKind.SIGNALED,
        code: Signal.SIGKILL,
      })
      expect(spare.exited).toBe(false)
    }, true),
  TEST_MS,
)

test(
  "a program whose relay exits without an answer while it falls asleep still wakes",
  () =>
    withSlots(async (shell, slots) => {
      // Another user keeps the relay running, so the page asks it to drop the program.
      const other = await notificationGuest()
      atNextDrop(slots, (relay) => relay.completePhysicalExit())
      await shell.asleep()
      await other.bridge.closed
      expect(await shell.ask(Ask.FILE)).toBe(1)
      expect(slots.countedWorkers(NOTIFY)).toHaveLength(2)
    }),
  TEST_MS,
)

/** Execs in a program that slept before, with no Worker slot to spare. */
async function execAfterSleep(shell: RestoreShell, slots: RuntimeQuotaHarness): Promise<void> {
  await shell.asleep()
  expect(await shell.ask(Ask.FILE)).toBe(1)
  slots.holdTerminated = isRelay
  slots.slotCap = slots.liveCountedSlots
  shell.send(Ask.EXEC)
}

async function finishExec({ send, command }: RestoreShell): Promise<void> {
  // The new program reads this line and exits.
  send(Ask.QUIT)
  expect((await command.result).exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
}

test(
  "a program that slept keeps its Worker and its relay when it execs",
  () =>
    withSlots(async (shell, slots) => {
      const connections = () =>
        slots
          .countedWorkers(NOTIFY)
          .at(-1)!
          .posted.filter((message) => typeof message === "object" && message && "port" in message)
      await execAfterSleep(shell, slots)
      await eventually(() => connections().length, 2)
      await finishExec(shell)
      expect(slots.countedWorkers()).toHaveLength(4)
      expect(slots.quotaErrors).toEqual([])
    }),
  TEST_MS,
)

test(
  "a program that slept execs although its relay fails, once the relay has left its slot",
  () =>
    withSlots(async (shell, slots) => {
      const failed = Promise.withResolvers<TrackedRealWorker>()
      atNextDrop(slots, (relay) => {
        relay.worker.onerror!(new ErrorEvent("error"))
        failed.resolve(relay)
      })
      await execAfterSleep(shell, slots)
      const relay = await failed.promise
      expect(relay).toMatchObject({ terminated: true, exited: false })
      relay.completePhysicalExit()
      await finishExec(shell)
      expect(slots.countedWorkers(NOTIFY)).toHaveLength(3)
    }),
  TEST_MS,
)
