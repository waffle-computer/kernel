import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { CommandScopes } from "../browser/process-broker/command-scopes.js"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { runCommand } from "../browser/run-command.js"
import { BootOutcomeKind, createRuntime, type Runtime } from "../index.js"
import { commandExecTransfer, commandTransferBytes } from "../proc/command-transfer.js"
import { controlStore } from "../proc/control.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { CommandPrograms } from "../proc/types.js"
import {
  createWorkerProcessTransport,
  workerProcessState,
  type WorkerProcessTransport,
} from "../proc/worker-client.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { testReservations } from "./fixtures/shared-memory-platform.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)

// A teardown on the page waits for news that arrives as a page task, such as a Worker's stop
// report. Meanwhile other Workers may change the wake word it waits on during every pass. The wait
// must still give the page its tasks, or the news never arrives while the changes go on.

const GUEST = "/bin/sleeper"
/** How long the page holds a stop report, so the teardown is waiting when it arrives. */
const REPORT_DELAY_MS = 20
/** The changes end after this long, so a page that never gets a task still comes back. */
const CHANGES_CAP_MS = 20_000

/** Changes a directory's wake word, as a Worker does, on each pass of the loop that waits on it. */
class BusyDirectory {
  #until: number | undefined
  /** Whether the cap ended the changes before the loop did. */
  expired = false

  change(wake: Int32Array): void {
    this.#until ??= performance.now() + CHANGES_CAP_MS
    if (performance.now() >= this.#until) {
      this.expired = true
      return
    }
    Atomics.add(wake, 0, 1)
    Atomics.notify(wake, 0)
  }
}

/** Writes one byte, then blocks in `poll_oneoff` until it is killed. */
const SLEEPER = `(module
  (import "wasi_snapshot_preview1" "poll_oneoff"
    (func $poll (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write"
    (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "_start")
    (i32.store (i32.const 512) (i32.const 1024))
    (i32.store (i32.const 516) (i32.const 1))
    (drop (call $write (i32.const 1) (i32.const 512) (i32.const 1) (i32.const 520)))
    (i32.store (i32.const 16) (i32.const 1))
    (i64.store (i32.const 24) (i64.const 30000000000))
    (loop $again
      (drop (call $poll (i32.const 0) (i32.const 128) (i32.const 1) (i32.const 256)))
      (br $again))))`

interface BusyRuntime {
  readonly runtime: Runtime
  readonly directory: BusyDirectory
  /** How many stop reports reached the page. */
  readonly reports: () => number
}

/** A runtime whose directory changes on every cleanup check once its root is stopping. */
async function busyRuntime(): Promise<BusyRuntime> {
  const preview1 = new URL("../browser/preview1-worker.ts", import.meta.url).href
  const directory = new BusyDirectory()
  let stopping = false
  let reports = 0
  class BusyBroker extends BrowserProcessBroker {
    override stopCommandRoot(root: WorkerProcessTransport): void {
      stopping = true
      super.stopCommandRoot(root)
    }
    override checkCommandCleanup(root: WorkerProcessTransport, mayCollect: boolean): boolean {
      const done = super.checkCommandCleanup(root, mayCollect)
      if (stopping) directory.change(workerProcessState(root).wake)
      return done
    }
  }
  const runtime = createRuntime({
    processHost: (options) => new BusyBroker(options),
    workers: {
      preview1: () => {
        const worker = new Worker(preview1)
        const terminate = worker.terminate.bind(worker)
        worker.terminate = (async () => {
          await new Promise((resolve) => setTimeout(resolve, REPORT_DELAY_MS))
          await terminate()
          reports++
        }) as unknown as Worker["terminate"]
        return worker
      },
    },
  })
  onTestFinished(() => runtime.dispose())
  await runtime.filesystem.mkdirp("/bin")
  await runtime.filesystem.writeFile(GUEST, await compileWat("sleeper.wat", SLEEPER), {
    mode: 0o755,
  })
  return { runtime, directory, reports: () => reports }
}

test("a booted system stops while its directory changes on every pass", async () => {
  const { runtime, directory, reports } = await busyRuntime()
  const booted = await runtime.boot(GUEST)
  expect(await booted.forceStop()).toEqual({ kind: BootOutcomeKind.STOPPED })
  expect(reports()).toBeGreaterThan(0)
  expect(directory.expired).toBe(false)
})

test("a stopped command ends while its directory changes on every pass", async () => {
  const { runtime, directory, reports } = await busyRuntime()
  const started = Promise.withResolvers<void>()
  const stop = new AbortController()
  const command = runCommand(
    runtime,
    GUEST,
    { filesystem: "runtime-root", stdout: { onChunk: () => started.resolve() as undefined } },
    stop.signal,
  )
  await Promise.race([started.promise, command.result])
  stop.abort()
  await command.result
  expect(reports()).toBeGreaterThan(0)
  expect(directory.expired).toBe(false)
})

test("an exec join ends while its directory changes on every pass", async () => {
  const transport = createWorkerProcessTransport({
    identity: new ProcessIdentityAllocator().buffer,
    capacity: 4,
  })
  const commandTransfer = new SharedArrayBuffer(commandTransferBytes(transport.directory))
  const { wake } = workerProcessState(transport)
  const directory = new BusyDirectory()
  let joining = false
  const root: WorkerProcessTransport = {
    ...transport,
    // The join reads this between its wake sample and its wait.
    get commandTransfer() {
      if (joining) directory.change(wake)
      return commandTransfer
    },
  }
  const scopes = new CommandScopes()
  scopes.register(root, {}, CommandPrograms.BYTE_BACKED, { reservations: testReservations() })
  const handoff = commandExecTransfer(root)!
  controlStore(handoff, 0, root.generation + 1)
  joining = true
  setTimeout(() => {
    controlStore(handoff, 0, 0)
    Atomics.notify(wake, 0)
  }, 0)
  await scopes.joinExec(root)
  expect(directory.expired).toBe(false)
})
