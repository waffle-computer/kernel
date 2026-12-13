import { afterEach, expect, test, setDefaultTimeout } from "bun:test"
import { commandRootReleased } from "../browser/command-owner.js"
import { hasCommandLeaderWaiter } from "../browser/process-broker/retirement/command-leader.js"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { runCommand } from "../browser/run-command.js"
import { directoryJob, findDirectoryProcess } from "../proc/directory.js"
import { atomicsWaitAsync } from "../proc/intrinsics/host.js"
import { readOutcome } from "../proc/outcome.js"
import {
  CommandLeaderExit,
  JobLifetime,
  ProcessErrno,
  ProcessError,
  ProcessExitKind,
  Signal,
} from "../proc/types.js"
import type { WorkerProcessTransport } from "../proc/worker-client.js"
import { createRuntime, type Runtime } from "../runtime.js"
import { inProcessOwner } from "./owner-page-helpers.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)
const PROGRAM = "/bin/leader"
const source = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])

let active: Runtime | undefined
afterEach(async () => {
  await active?.dispose()
  active = undefined
})

class TestBroker extends BrowserProcessBroker {
  readonly spawning = Promise.withResolvers<WorkerProcessTransport>()
  readonly published = Promise.withResolvers<{ root: WorkerProcessTransport; pid: number }>()
  reply?: Promise<void>
  readonly stops: number[] = []

  override async commandSpawn(...args: Parameters<BrowserProcessBroker["commandSpawn"]>) {
    this.spawning.resolve(args[0])
    const pid = await super.commandSpawn(...args)
    this.published.resolve({ root: args[0], pid })
    await this.reply
    return pid
  }

  override stopCommandRoot(root: WorkerProcessTransport) {
    this.stops.push(root.pid)
    super.stopCommandRoot(root)
  }

  override stopCommandJob(root: WorkerProcessTransport, job: number) {
    this.stops.push(job)
    super.stopCommandJob(root, job)
  }
}

async function fixture(refuse = false) {
  const started = Promise.withResolvers<void>()
  let broker!: TestBroker
  const owner = inProcessOwner({
    barrier(step) {
      if (refuse && step === "prepared") throw new ProcessError(ProcessErrno.AGAIN, "refused")
    },
  })
  const runtime = createRuntime({
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: owner.source,
    },
    filesystem: { storage: "memory" },
    processHost: (options) => (broker = new TestBroker(options)),
  })
  active = runtime
  runtime.registerAdapter("leader", (context) => {
    context.started()
    started.resolve()
    return { terminate() {} }
  })
  runtime.registerProgram(PROGRAM, { adapter: "leader", source })
  await runtime.filesystem.writeFile(PROGRAM, source, { mode: 0o755 })
  const supervisor = await (await runtime.processes()).ready()
  return { runtime, broker, supervisor, started: started.promise }
}

const killed = { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL, status: 137 }
const exited = { kind: ProcessExitKind.EXITED, code: 23, status: 23 }

async function collectFirst({
  terminal,
  delayReply,
  normalExit,
}: { terminal?: boolean; delayReply?: boolean; normalExit?: boolean } = {}) {
  const { runtime, broker, supervisor, started } = await fixture()
  const resume = Promise.withResolvers<void>()
  const parked = Promise.withResolvers<void>()
  if (delayReply) broker.reply = resume.promise
  const tty = terminal ? runtime.openTerminal() : undefined
  // Hold just the command's continuation. The owner and broker still get all native wakes.
  const wait: typeof atomicsWaitAsync = (...args) => {
    const wake = atomicsWaitAsync(...args)
    parked.resolve()
    return { async: true, value: resume.promise.then(() => wake.value) }
  }
  const command = runCommand(
    runtime,
    PROGRAM,
    {
      filesystem: "runtime-root",
      terminal: tty,
      onLeaderExit: normalExit ? CommandLeaderExit.JOIN : CommandLeaderExit.STOP,
    },
    new AbortController().signal,
    wait,
  )
  void command.result.catch(() => {})
  try {
    const { root, pid } = await broker.published.promise
    await started
    expect(hasCommandLeaderWaiter(root)).toBe(true)
    if (!delayReply) await parked.promise
    const state = findDirectoryProcess(root, pid)!
    const group = directoryJob(root.directory, state.jobSlot, state.job)
    expect(group.jobLifetime).toBe(JobLifetime.CALLER_FATAL)
    const reaped = Promise.withResolvers<void>()
    const off = supervisor.onJobReap((job) => {
      if (job === group.id) reaped.resolve()
    })
    try {
      if (normalExit) supervisor.exit(pid, exited.code)
      supervisor.kill(root.pid, Signal.SIGKILL)
      await reaped.promise
    } finally {
      off()
    }
    expect(supervisor.job(group.id)).toBeUndefined()
    expect(() => readOutcome(group.outcome)).toThrow("process incarnation was collected")
    expect(broker.stops).toEqual([])
    resume.resolve()
    const result = await command.result
    expect(result.exit).toEqual(normalExit ? exited : killed)
    const target = terminal ? group.id : root.pid
    expect(broker.stops).toEqual(normalExit ? [] : [target])
    expect(hasCommandLeaderWaiter(root)).toBe(false)
    tty?.close()
    await commandRootReleased(root)
    expect(Array.from(supervisor.table.jobValues())).toEqual([])
  } finally {
    resume.resolve()
    tty?.close()
  }
}

test("join retains a caller-fatal leader collected before its wake", () => collectFirst())
test("terminal joinJob retains a caller-fatal leader collected before its wake", () =>
  collectFirst({ terminal: true }))
test("collection can beat delivery of the leader pid", () => collectFirst({ delayReply: true }))
test("join preserves a normal leader exit when a signal kills the parent", () =>
  collectFirst({ normalExit: true }))

test("normal command completion releases its waiter", async () => {
  const { runtime, broker, supervisor, started } = await fixture()
  const running = runtime.spawn(PROGRAM, [])
  const { root, pid } = await broker.published.promise
  await started
  expect(hasCommandLeaderWaiter(root)).toBe(true)
  supervisor.exit(pid, exited.code)
  expect((await running.result).exit).toEqual(exited)
  expect(hasCommandLeaderWaiter(root)).toBe(false)
  expect(Array.from(supervisor.table.jobValues())).toEqual([])
})

test("a refused spawn releases its waiter without a leader pid", async () => {
  const { runtime, broker, supervisor } = await fixture(true)
  const running = runtime.spawn(PROGRAM, [])
  const root = await broker.spawning.promise
  expect(hasCommandLeaderWaiter(root)).toBe(true)
  expect(await running.result.catch((error: unknown) => error)).toMatchObject({
    errno: ProcessErrno.AGAIN,
  })
  expect(hasCommandLeaderWaiter(root)).toBe(false)
  expect(Array.from(supervisor.table.jobValues())).toEqual([])
})

test("runtime disposal releases the active command waiter", async () => {
  const { runtime, broker, started } = await fixture()
  const running = runtime.spawn(PROGRAM, [])
  const { root } = await broker.published.promise
  await started
  expect(hasCommandLeaderWaiter(root)).toBe(true)
  const result = running.result.catch((error: unknown) => error)
  await runtime.dispose()
  expect(await result).toMatchObject({ message: "Runtime was disposed while running a command" })
  expect(hasCommandLeaderWaiter(root)).toBe(false)
})
