import { afterEach, expect, test } from "bun:test"
import { CapturedMemoryKind, type SleepRestoreSource } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { ContinuationAbi } from "../interrupt/continuation-abi.js"
import { OwnerPageType } from "../proc/owner/message-types.js"
import { Signal } from "../proc/types.js"
import { bounded } from "../testing/page-runner/driver.js"
import { eventually } from "./fixtures/relay-lanes.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { Ask, Held, WINDOW } from "./sleep-restore-guest.js"
import { withRestoreShell, type RestoreShell } from "./sleep-restore-shell.js"

useGlobalWorkerRestore(afterEach)

const TEST_MS = 240_000
const EIO = 29
const ONE_A = 0x100 + "a".charCodeAt(0)

/** Each request finds the guest asleep, so its operation is a new image's first use. */
async function wakeWith(shell: RestoreShell, ask: Ask): Promise<number> {
  await shell.asleep()
  return shell.ask(ask)
}

async function everyTerminalOperation(shell: RestoreShell) {
  expect(await wakeWith(shell, Ask.POLL)).toBe(0)
  expect(await wakeWith(shell, Ask.WRITE)).toBe(0)
  expect(await wakeWith(shell, Ask.POLL)).toBe(1)
  expect(await wakeWith(shell, Ask.READ)).toBe(ONE_A)
  expect(await wakeWith(shell, Ask.WINDOW)).toBe(WINDOW.rows + WINDOW.cols * 0x1_0000)
  expect(await wakeWith(shell, Ask.OPEN_PTY)).toBe(0)
  expect(await wakeWith(shell, Ask.CLOSE_COPY)).toBe(0)
  expect(await wakeWith(shell, Ask.WRITE)).toBe(0)
  expect(await wakeWith(shell, Ask.READ)).toBe(ONE_A)
  expect(await wakeWith(shell, Ask.CLOSE_LAST)).toBe(0)
  expect(await wakeWith(shell, Ask.READ)).toBe(EIO * 0x1_0000)
}

test(
  "a warm wake serves every terminal operation first, and only the last close hangs up",
  () =>
    withRestoreShell(
      async (shell) => {
        await everyTerminalOperation(shell)
        expect(shell.wire.warm).toEqual(Array(11).fill(true))
      },
      { preload: true },
    ),
  TEST_MS,
)

test(
  "a cold wake serves every terminal operation first",
  () =>
    withRestoreShell(
      async (shell) => {
        // Handing out the display ends preloading, even where no display can start.
        await shell.runtime.display().catch(() => {})
        await everyTerminalOperation(shell)
        expect(shell.wire.warm).toEqual(Array(11).fill(false))
      },
      { preload: true },
    ),
  TEST_MS,
)

test(
  "repeated sleeps keep locks and shared offsets, and a later close still drops the range lock",
  () =>
    withRestoreShell(async (shell) => {
      for (let sleep = 1; sleep <= 3; sleep++) {
        await shell.asleep()
        expect(await shell.heldLocks()).toBe(Held.BOTH)
        expect(await shell.ask(Ask.FILE)).toBe(sleep)
        expect(await shell.heldLocks()).toBe(Held.BOTH)
      }
      expect(shell.wire.restores).toHaveLength(3)
      const epochs = shell.wire.restores.map(({ wake }) => wake.wakeEpoch)
      expect(epochs).toEqual(epochs.toSorted((a, b) => a - b))
      expect(new Set(epochs).size).toBe(3)
      expect(await wakeWith(shell, Ask.FILE_CLOSE)).toBe(0)
      expect(await shell.heldLocks()).toBe(Held.FLOCK)
      shell.send(Ask.QUIT)
      expect((await shell.command.result).exit).toMatchObject({ code: 7 })
      expect(await shell.heldLocks()).toBe(Held.NONE)
      expect(shell.wire.count(OwnerPageType.WAKE_REJECTED)).toBe(0)
    }),
  TEST_MS,
)

/** Break the captured frame, not the header, so the replacement fails only once it replays. */
function breakFrame({ snapshot }: SleepRestoreSource): void {
  const memory = snapshot.memory!
  const { trailer_bytes: trailer } = ContinuationAbi.record
  const view = new DataView(memory.data)
  const offset = (address: number) => {
    if (memory.kind === CapturedMemoryKind.DENSE) return address
    const page = memory.indices.indexOf(Math.floor(address / memory.pageBytes))
    if (page < 0) throw new Error("Arena page was not captured")
    return page * memory.pageBytes + (address % memory.pageBytes)
  }
  const globals = snapshot.top - trailer
  const frame = globals - view.getUint32(offset(globals), true) - trailer
  view.setUint32(offset(frame), 0x7fff_ffff, true)
}

test(
  "a replay failure and then a permit revoked after replay keep every lock and descriptor",
  () =>
    withRestoreShell(async (shell) => {
      const { wire, command } = shell
      const replayed = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      await shell.asleep()
      wire.guests.length = 0
      wire.onRestore = (source) => {
        wire.onRestore = undefined
        breakFrame(source)
      }
      wire.onReady = () => {
        wire.onReady = undefined
        replayed.resolve()
        return release.promise
      }
      shell.send(Ask.FILE)
      await bounded(replayed.promise, 30_000, "second attempt")
      // The first attempt bound the process, then failed while it replayed.
      const failure = wire.guests.findIndex(({ type }) => type === WorkerMessageType.WAKE_FAILED)
      expect(
        wire.guests
          .slice(0, failure)
          .some(
            (message) =>
              message.type === WorkerMessageType.PHASE && message.name === "worker-start",
          ),
      ).toBe(true)
      expect(wire.count(OwnerPageType.WAKE_REJECTED)).toBe(1)
      expect(await shell.heldLocks()).toBe(Held.BOTH)
      // The second has replayed. Revoke its permit while its readiness is on the wire.
      await command.signal(Signal.SIGSTOP)
      await eventually(() => wire.count(OwnerPageType.WAKE_REJECTED), 2)
      release.resolve()
      expect(await shell.heldLocks()).toBe(Held.BOTH)
      expect(wire.count(OwnerPageType.WAKE_COMMITTED)).toBe(0)
      await command.signal(Signal.SIGCONT)
      expect(await shell.reply(Ask.FILE)).toBe(1)
      expect(wire.count(OwnerPageType.WAKE_COMMITTED)).toBe(1)
      expect(wire.restores.map(({ wake }) => wake.wakeEpoch)).toEqual([1, 2, 3])
      expect(await shell.heldLocks()).toBe(Held.BOTH)
      expect(await wakeWith(shell, Ask.FILE)).toBe(2)
      expect(await wakeWith(shell, Ask.WRITE)).toBe(0)
      expect(await shell.ask(Ask.READ)).toBe(ONE_A)
    }),
  TEST_MS,
)
