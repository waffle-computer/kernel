import { afterEach, expect, test } from "bun:test"
import { OwnerPageType } from "../proc/owner/message-types.js"
import { ProcessExitKind, Signal } from "../proc/types.js"
import { RuntimeQuotaHarness, type TrackedRealWorker } from "./fixtures/main-spare-harness.js"
import { notificationGuest, type NotificationGuest } from "./fixtures/notification-guest.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { Ask } from "./sleep-restore-guest.js"
import { withRestoreShell, type RestoreShell, type ShellOptions } from "./sleep-restore-shell.js"

// A sleeping program has no Worker and no notification relay. These tests take away the slot or the
// relay that it needs next, and kill it while it waits.

useGlobalWorkerRestore(afterEach)

const TEST_MS = 120_000
const NOTIFY = "waffle-notify"
const PREVIEW1 = "waffle-preview1"
/** Longer than `IDLE_THREAD_WORKER_MS`, after which a spare Worker stops. */
const SPARE_EXPIRED_MS = 60_000

/** Enough that memory kept by each try shows. */
const REFUSED_TRIES = 3

const isRelay = ({ name }: TrackedRealWorker) => name === NOTIFY

/** Stopped relays keep their slot. */
const HOLD_RELAYS = {
  prepare: (slots: RuntimeQuotaHarness) => {
    slots.holdTerminated = isRelay
  },
}

interface SlotOptions extends Pick<ShellOptions, "preload" | "runtime"> {
  readonly prepare?: (slots: RuntimeQuotaHarness) => unknown
}

async function withSlots(
  run: (shell: RestoreShell, slots: RuntimeQuotaHarness, errors: unknown[]) => Promise<void>,
  { prepare, ...options }: SlotOptions = {},
): Promise<void> {
  const slots = new RuntimeQuotaHarness()
  const errors: unknown[] = []
  await withRestoreShell(
    async (shell) => {
      try {
        await run(shell, slots, errors)
      } finally {
        slots.releaseAll()
      }
    },
    {
      quota: slots,
      ...options,
      prepare: async () => void (await prepare?.(slots)),
      onError: (error) => errors.push(error),
    },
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
      await shell.asleep()
      slots.slotCap = 2
      shell.send(Ask.FILE)
      await eventually(() => shell.wire.count(OwnerPageType.WAKE_REJECTED) > 0, true)
      expect(slots.quotaErrors).not.toEqual([])
      slots.releaseAll()
      expect(await shell.reply(Ask.FILE)).toBe(1)
    }, HOLD_RELAYS),
  TEST_MS,
)

test(
  "a wake whose relay finds no slot gives its Worker back and does not wait for it to leave",
  () =>
    withSlots(
      async (shell, slots) => {
        await shell.asleep()
        const [spare] = slots.spares().filter(({ exited }) => !exited)
        // The wake takes the spare, which has the last slot, so its relay finds none.
        slots.slotCap = slots.liveCountedSlots
        shell.send(Ask.FILE)
        await eventually(() => spare!.terminated, true)
        expect(slots.quotaErrors).toContain(NOTIFY)
        slots.slotCap += 2
        expect(await shell.reply(Ask.FILE)).toBe(1)
        expect(spare!.exited).toBe(false)
      },
      {
        preload: true,
        prepare: (slots) => {
          slots.holdTerminated = (entry) => isRelay(entry) || entry.isMainSpare()
        },
      },
    ),
  TEST_MS,
)

test(
  "a wake that is refused a Worker again and again keeps no memory of its tries",
  async () => {
    // Another user keeps the relay running, and the relay keeps what a program shared with it.
    let other: NotificationGuest | undefined
    const prepare = async () => void (other = await notificationGuest())
    try {
      await withSlots(
        async (shell, slots) => {
          const reserved = () => shell.ledger.snapshot().reservedBytes
          await shell.asleep()
          const asleep = reserved()
          slots.slotCap = slots.liveCountedSlots
          shell.send(Ask.FILE)
          await eventually(
            () => shell.wire.count(OwnerPageType.WAKE_REJECTED) >= REFUSED_TRIES,
            true,
          )
          await eventually(reserved, asleep)
          slots.slotCap = Number.POSITIVE_INFINITY
          expect(await shell.reply(Ask.FILE)).toBe(1)
        },
        { prepare },
      )
    } finally {
      await other?.bridge.dispose()
    }
  },
  TEST_MS,
)

test(
  "a page that closes while a wake makes its relay sends the wake's Worker nothing",
  () => {
    let making: (() => void) | undefined
    const notification = () => {
      making?.()
      return new Worker(new URL("../browser/notification-worker.ts", import.meta.url), {
        name: NOTIFY,
      })
    }
    return withSlots(
      async (shell, slots) => {
        await shell.asleep()
        const made = slots.tracked.length
        const closing = Promise.withResolvers<void>()
        making = () => {
          making = undefined
          closing.resolve(shell.runtime.dispose())
        }
        shell.send(Ask.FILE)
        await closing.promise
        const woken = slots.tracked.slice(made).filter(({ name }) => name === PREVIEW1)
        expect(woken).toHaveLength(1)
        expect(woken[0]).toMatchObject({ posted: [], terminated: true })
      },
      { runtime: { workers: { notification } } },
    )
  },
  TEST_MS,
)

test(
  "a program whose relay refuses to stop as it falls asleep still wakes",
  () => {
    const refusal = new Error("relay refused to stop")
    return withSlots(
      async (shell, slots, errors) => {
        const [refused] = slots.countedWorkers(NOTIFY)
        try {
          await shell.asleep()
          expect(errors.splice(0)).toEqual([refusal])
          slots.terminateFailure = undefined
          expect(await shell.ask(Ask.FILE)).toBe(1)
          expect(slots.countedWorkers(NOTIFY)).toHaveLength(2)
        } finally {
          // The page gave this one up.
          refused!.completePhysicalExit()
        }
      },
      {
        prepare: (slots) => {
          slots.terminateFailure = (entry) => (isRelay(entry) ? refusal : undefined)
        },
      },
    )
  },
  TEST_MS,
)

/** Wakes a program that finds no slot for its Worker, because the spare that has one never leaves. */
async function wakeWithoutSlot(
  shell: RestoreShell,
  slots: RuntimeQuotaHarness,
): Promise<TrackedRealWorker> {
  slots.holdTerminated = (entry) => entry.isMainSpare()
  await shell.asleep()
  shell.advance(SPARE_EXPIRED_MS)
  const spare = slots.spares().at(-1)!
  expect(spare).toMatchObject({ terminated: true, exited: false })
  slots.slotCap = slots.liveCountedSlots
  shell.send(Ask.FILE)
  await eventually(() => slots.quotaErrors.includes(PREVIEW1), true)
  return spare
}

test(
  "a wake takes the first free slot while an idle Worker never leaves",
  () =>
    withSlots(
      async (shell, slots) => {
        const spare = await wakeWithoutSlot(shell, slots)
        // One for the Worker and one for its relay.
        slots.slotCap += 2
        expect(await shell.reply(Ask.FILE)).toBe(1)
        expect(spare.exited).toBe(false)
      },
      { preload: true },
    ),
  TEST_MS,
)

test(
  "a kill ends a wake that finds no slot because an idle Worker never leaves",
  () =>
    withSlots(
      async (shell, slots) => {
        const spare = await wakeWithoutSlot(shell, slots)
        void shell.command.kill()
        expect((await shell.command.result).exit).toMatchObject({
          kind: ProcessExitKind.SIGNALED,
          code: Signal.SIGKILL,
        })
        expect(spare.exited).toBe(false)
      },
      { preload: true },
    ),
  TEST_MS,
)

test(
  "a program whose relay exits without an answer while it falls asleep still wakes",
  () => {
    let other: NotificationGuest
    return withSlots(
      async (shell, slots) => {
        await shell.asleep()
        await other.bridge.closed
        expect(await shell.ask(Ask.FILE)).toBe(1)
        expect(slots.countedWorkers(NOTIFY)).toHaveLength(2)
      },
      {
        prepare: async (slots) => {
          // Another user keeps the relay running, so the page asks it to drop the program.
          other = await notificationGuest()
          atNextDrop(slots, (relay) => relay.completePhysicalExit())
        },
      },
    )
  },
  TEST_MS,
)
