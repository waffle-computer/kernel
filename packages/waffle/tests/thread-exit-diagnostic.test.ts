import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { TerminalOutputs } from "../browser/process-broker/terminal-outputs.js"
import type { RuntimeWorkerMessage } from "../browser/worker/contracts.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { isRevoked } from "../core/filesystem-section.js"
import { claimOutcome, readOutcome } from "../proc/outcome.js"
import { LaunchObserver } from "./fixtures/launch-observer.js"
import { eventually, TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { awaitWord, GO, NEVER, spawnThread, threaded } from "./fixtures/sibling-guests.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"

let launch: LaunchObserver
beforeEach(() => {
  launch = new LaunchObserver()
})
afterEach(() => launch.dispose())
useGlobalWorkerRestore(afterEach)

async function parked(main: string, secondary: string) {
  const command = await launch.start(await threaded(spawnThread() + main, secondary))
  await eventually(() => launch.waitOf(launch.main!)?.address, GO)
  await eventually(() => launch.waitOf(launch.sibling!)?.address, NEVER)
  return command
}

/** Withhold one real Worker message before the broker records or handles it. */
function holdMessage(secondary: boolean, type: RuntimeWorkerMessage["type"]) {
  const images = launch.images
  const worker = Array.from(images.images).find((image) => images.tids.has(image) === secondary)!
  const receive = worker.onmessage!.bind(worker)
  let held: MessageEvent<RuntimeWorkerMessage> | undefined
  worker.onmessage = (event: MessageEvent<RuntimeWorkerMessage>) => {
    if (event.data.type !== type) return receive(event)
    held = event
  }
  return {
    crash() {
      worker.onerror!({ preventDefault() {}, message: "worker failed" } as ErrorEvent)
    },
    held: () => held !== undefined,
    message: () => held?.data,
    release() {
      worker.onmessage = receive
      if (held) receive(held)
    },
  }
}

test.each([
  ["main", false],
  ["secondary", true],
] as const)(
  "a trap in %s keeps stderr writable after the other image reports its exit",
  async (_image, secondary) => {
    const trap = " unreachable"
    const command = await parked(
      awaitWord(GO) + (secondary ? "" : trap),
      awaitWord(NEVER) + (secondary ? trap : ""),
    )
    const claimant = secondary ? launch.sibling! : launch.main!
    const observer = holdMessage(!secondary, WorkerMessageType.EXIT)
    // Command cleanup also services the terminal on directory wakes. Hold both routes.
    const credit = holdMessage(secondary, WorkerMessageType.TERMINAL_OUTPUT)
    const service = spyOn(TerminalOutputs.prototype, "service").mockImplementation(() => {})
    try {
      launch.images.signal(secondary ? NEVER : GO)
      await eventually(credit.held, true)
      launch.images.signal(secondary ? GO : NEVER)
      await eventually(observer.held, true)
      expect(observer.message()).toMatchObject({ claimed: false })
      observer.release()
      expect(readOutcome(launch.signals.outcome)).toMatchObject({ kind: "exited", code: 1 })
      expect(isRevoked(claimant.filesystem)).toBe(false)
      expect(launch.images.finished.size).toBe(1)
    } finally {
      service.mockRestore()
      credit.release()
    }
    const report = holdMessage(secondary, WorkerMessageType.ERROR)
    await eventually(report.held, true)
    expect(report.message()).toMatchObject({ claimed: true })
    expect(isRevoked(claimant.filesystem)).toBe(false)
    report.release()
    const result = await launch.program.settled(command)
    expect(result.exit).toMatchObject({ kind: "exited", code: 1 })
    expect(new TextDecoder().decode(result.stderr.bytes)).toContain("RuntimeError")
  },
  TEST_CAP_MS,
)

test(
  "an external exit completes once both observers report",
  async () => {
    const command = await parked(awaitWord(GO), awaitWord(NEVER))
    const first = holdMessage(false, WorkerMessageType.EXIT)
    const last = holdMessage(true, WorkerMessageType.EXIT)
    const exit = { kind: "exited", code: 17 } as const
    expect(claimOutcome(launch.signals.outcome, exit)).toMatchObject(exit)
    await eventually(last.held, true)
    await eventually(first.held, true)
    expect(first.message()).toMatchObject({ claimed: false })
    expect(last.message()).toMatchObject({ claimed: false })
    first.release()
    expect(isRevoked(launch.sibling!.filesystem)).toBe(false)
    last.release()
    expect((await launch.program.settled(command)).exit).toMatchObject(exit)
  },
  TEST_CAP_MS,
)

test(
  "proc_exit confirms as soon as its selector reports, even with a pending peer",
  async () => {
    const command = await parked(
      awaitWord(GO),
      awaitWord(NEVER) + " (call $proc_exit (i32.const 23))",
    )
    const observer = holdMessage(false, WorkerMessageType.EXIT)
    const claimant = holdMessage(true, WorkerMessageType.EXIT)
    launch.images.signal(NEVER)
    await eventually(claimant.held, true)
    await eventually(observer.held, true)
    expect(claimant.message()).toMatchObject({ claimed: true, code: 23 })
    expect(observer.message()).toMatchObject({ claimed: false, code: 23 })
    claimant.release()
    expect(isRevoked(launch.main!.filesystem)).toBe(true)
    observer.release()
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 23 })
  },
  TEST_CAP_MS,
)

test(
  "a pending thread return can be the last report after an external exit",
  async () => {
    const command = await parked(awaitWord(GO), awaitWord(NEVER))
    const last = holdMessage(true, WorkerMessageType.THREAD_RETURNED)
    launch.images.signal(NEVER)
    await eventually(last.held, true)
    const exit = { kind: "exited", code: 29 } as const
    expect(claimOutcome(launch.signals.outcome, exit)).toMatchObject(exit)
    await eventually(() => launch.images.finished.size, 2)
    expect(isRevoked(launch.main!.filesystem)).toBe(false)
    last.release()
    expect((await launch.program.settled(command)).exit).toMatchObject(exit)
  },
  TEST_CAP_MS,
)

test.each([
  ["main", false],
  ["secondary", true],
] as const)(
  "a crash in %s after selection leaves no outstanding exit report",
  async (_image, secondary) => {
    const exit = " (call $proc_exit (i32.const 31))"
    const command = await parked(
      awaitWord(GO) + (secondary ? "" : exit),
      awaitWord(NEVER) + (secondary ? exit : ""),
    )
    const claimant = holdMessage(secondary, WorkerMessageType.EXIT)
    launch.images.signal(secondary ? NEVER : GO)
    await eventually(claimant.held, true)
    await eventually(() => launch.images.finished.size, 2)
    expect(isRevoked(launch.main!.filesystem)).toBe(false)
    claimant.crash()
    expect((await launch.program.settled(command)).exit).toMatchObject({ kind: "exited", code: 31 })
  },
  TEST_CAP_MS,
)
