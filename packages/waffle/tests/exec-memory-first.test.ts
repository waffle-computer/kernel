import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { PreloadedImage } from "../browser/process-broker/exec/preloaded-image.js"
import { enterHeldGuest, holdGuest } from "../browser/worker/held-guest.js"
import { EINTR, EIO, ENOMEM } from "../core/control/errno.js"
import { DispatchFlags, RuntimeSignalMode } from "../core/control/signal-restart.js"
import { Signal } from "../proc/types.js"
import { createRuntime } from "../runtime.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { KeptImages } from "../proc/supervisor/kept-images.js"
import { HeldPreloadWorker } from "./fixtures/held-preload-worker.js"
import { until } from "./fixtures/lazy-exec.js"
import { compileWat } from "./fixtures/preview1-runtime.js"

// `exec` gets the new program's memory while the old program can still carry on. These tests decide
// when the new program's Worker gets it, or that it never does.

const CALLER = "/bin/caller"
const TARGET = "/bin/target"
const TARGET_EXIT = 47
const CHANGED_EXIT = 48
const HANDLER_EXIT = 9
/** Marks a byte on the caller's stdout as an errno. Its handlers write their signal's number. */
const RETURNED = 128
/** Longer than a withdrawn `exec` ever lets a handler wait. */
const HELD_MS = 2500
const TIMER_MS = 20
/** The target's memory, whose size sets its charge apart from the caller's. */
const TARGET_PAGES = 2
const TARGET_BYTES = TARGET_PAGES * PAGE_BYTES
const LAUNCH_REFUSED = new Error("no notification connection")
const notificationWorker = new URL("../browser/notification-worker.ts", import.meta.url).href

const request = JSON.stringify({ executable: TARGET, argv: [TARGET], env: {}, cwd: "/", fds: [] })
const handled = [Signal.SIGCHLD, Signal.SIGINT, Signal.SIGUSR1, Signal.SIGUSR2]
const writeByte = `
  (i32.store (i32.const 100) (i32.const 200))
  (i32.store (i32.const 104) (i32.const 1))
  (drop (call $fd_write (i32.const 1) (i32.const 100) (i32.const 1) (i32.const 108)))`

const readByte = `
  (i32.store (i32.const 100) (i32.const 200))
  (i32.store (i32.const 104) (i32.const 1))
  (drop (call $fd_read (i32.const 0) (i32.const 100) (i32.const 1) (i32.const 108)))`

/**
 * Calls `exec` once, and again for every byte on its stdin. `SIGUSR1`'s handler ends the process, and
 * `SIGUSR2`'s waits for a byte.
 */
const callerProgram = compileWat(
  "memory-first.wat",
  `(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (import "runtime_proc" "claim_signal" (func $claim (param i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 1024) "${request.replaceAll('"', '\\"')}")
    (func (export "__waffle_signal_dispatch") (result i32)
      (local $claimed i32)
      (local.set $claimed (call $claim (i32.const 64)))
      (if (i32.eqz (local.get $claimed)) (then (return (i32.const ${DispatchFlags.NONE}))))
      (i32.store8 (i32.const 200) (local.get $claimed)) ${writeByte}
      (if (i32.eq (local.get $claimed) (i32.const ${Signal.SIGUSR1}))
        (then (call $proc_exit (i32.const ${HANDLER_EXIT}))))
      (if (i32.eq (local.get $claimed) (i32.const ${Signal.SIGUSR2})) (then ${readByte}))
      (i32.const ${DispatchFlags.RAN}))
    (func (export "_start")
      ${handled
        .map(
          (signal) =>
            `(drop (call $signal (i32.const ${signal}) (i32.const ${RuntimeSignalMode.HANDLE})))`,
        )
        .join("\n      ")}
      (loop $again
        (i32.store8 (i32.const 200)
          (i32.sub (i32.const ${RETURNED}) (call $exec (i32.const 1024) (i32.const ${request.length}))))
        ${writeByte}
        ${readByte}
        (br_if $again (i32.load (i32.const 108))))))`,
)

const exits = (code: number) =>
  compileWat(
    "target.wat",
    `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
      (memory (export "memory") ${TARGET_PAGES} ${TARGET_PAGES})
      (func (export "_start") (call $proc_exit (i32.const ${code}))))`,
  )

const cleanup: (() => void | Promise<void>)[] = []

function holdStop(worker: HeldPreloadWorker) {
  const stop = Promise.withResolvers<void>()
  worker.holdStop = stop.promise
  cleanup.push(stop.resolve)
  return stop
}

class ObservedImages extends KeptImages {
  readonly retry = Promise.withResolvers<void>()

  override released(): Promise<void> {
    this.retry.resolve()
    return super.released()
  }
}

let reports: ReturnType<typeof spyOn<Console, "error">>
beforeEach(() => {
  reports = spyOn(console, "error")
})
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
  // However an attempt ends, the runtime has nothing to report.
  const reported = reports.mock.calls.slice()
  reports.mockRestore()
  expect(reported).toEqual([])
})

/** The caller in its first `exec`, whose new program waits for its memory. */
async function waitingExec() {
  const workers: HeldPreloadWorker[] = []
  /** For every Worker, whether each of those before it had stopped when it was asked. */
  const stoppedBefore: boolean[][] = []
  const notifications = { refused: false }
  const asked = (worker: HeldPreloadWorker) => {
    stoppedBefore.push(workers.map(({ stopped }) => stopped))
    workers.push(worker)
  }
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      preview1: () => new HeldPreloadWorker(asked),
      notification: () => {
        const relay = new Worker(notificationWorker)
        const post = relay.postMessage.bind(relay)
        relay.postMessage = (...message: unknown[]) => {
          if (notifications.refused) throw LAUNCH_REFUSED
          post(...(message as Parameters<typeof post>))
        }
        return relay
      },
    },
  })
  cleanup.push(() => runtime.dispose())
  await runtime.filesystem.ready()
  await runtime.filesystem.mkdirp("/bin")
  const install = async (path: string, program: Promise<Uint8Array<ArrayBuffer>>) =>
    runtime.filesystem.writeFile(path, await program, { mode: 0o755 })
  await install(CALLER, callerProgram)
  await install(TARGET, exits(TARGET_EXIT))
  const output: number[] = []
  const input = new TransformStream<Uint8Array, Uint8Array>()
  const writer = input.writable.getWriter()
  const child = runtime.spawn(CALLER, [], {
    stdin: input.readable,
    stdout: { onChunk: (chunk) => void output.push(...chunk) },
  })
  /** The `count`th Worker that an `exec` started. */
  const started = async (count: number) => {
    await until(() => workers.length >= count, `preload ${count}`)
    return workers[count - 1]!
  }
  const worker = await started(1)
  // Both programs are private. The page may still hold earlier runtimes' shared backings.
  const holders = () =>
    runtime.sharedMemory
      .snapshot()
      .holders.filter(({ label, scope }) => label === "guest-memory" && scope === "worker")
  return {
    runtime,
    child,
    workers,
    worker,
    started,
    stoppedBefore,
    notifications,
    install,
    output,
    /** The errno the last `exec` returned. */
    returned: async () => {
      await until(() => output.some((byte) => byte > RETURNED), "the exec to return")
      return output.splice(0).find((byte) => byte > RETURNED)! - RETURNED
    },
    again: () => writer.write(new Uint8Array(1)),
    exit: async () => (await child.result).exit,
    /** The programs whose memory the ledger counts. The notification Worker's charge is empty. */
    charges: () => holders().filter(({ declaredBytes }) => declaredBytes > 0).length,
    targetCharges: () =>
      holders().filter(({ declaredBytes }) => declaredBytes === TARGET_BYTES).length,
  }
}

test("the new program starts in the Worker that already has its memory", async () => {
  const { worker, workers, charges, exit } = await waitingExec()
  expect(charges()).toBe(2)
  worker.go()
  expect(await exit()).toMatchObject({ kind: "exited", code: TARGET_EXIT })
  expect(workers.length).toBe(1)
  await until(() => charges() === 0, "the charges to end")
}, 30_000)

test("without memory, exec returns ENOMEM and works once there is some", async () => {
  const { worker, started, returned, again, charges, exit } = await waitingExec()
  worker.refuse(ENOMEM)
  expect(await returned()).toBe(ENOMEM)
  expect(worker.stopped).toBe(true)
  expect(charges()).toBe(1)
  await again()
  const second = await started(2)
  second.go()
  expect(await exit()).toMatchObject({ kind: "exited", code: TARGET_EXIT })
}, 30_000)

test("a Worker that fails to load is EIO, not a lack of memory", async () => {
  const { worker, returned, charges } = await waitingExec()
  worker.fail()
  expect(await returned()).toBe(EIO)
  expect(worker.stopped).toBe(true)
  expect(charges()).toBe(1)
}, 30_000)

test("a timer that fires faster than the Worker starts doesn't hold the exec up", async () => {
  const { child, worker, workers, output, exit } = await waitingExec()
  const timer = setInterval(() => void child.signal(Signal.SIGCHLD).catch(() => {}), TIMER_MS)
  try {
    await Bun.sleep(HELD_MS)
    const handlers = output.filter((byte) => byte === Signal.SIGCHLD).length
    // Every handler withdrew one attempt.
    expect(handlers).toBeGreaterThan(2)
    worker.go()
    expect(await exit()).toMatchObject({ kind: "exited", code: TARGET_EXIT })
  } finally {
    clearInterval(timer)
  }
  expect(workers.length).toBe(1)
}, 30_000)

test("a refusal between two attempts reaches the caller", async () => {
  const { child, worker, workers, output, returned } = await waitingExec()
  await child.signal(Signal.SIGCHLD)
  await until(() => output.includes(Signal.SIGCHLD), "the handler")
  worker.refuse(ENOMEM)
  expect(await returned()).toBe(ENOMEM)
  expect(workers.length).toBe(1)
}, 30_000)

test("a file that changes between two attempts gets its own Worker", async () => {
  const { child, worker, started, install, exit } = await waitingExec()
  await install(TARGET, exits(CHANGED_EXIT))
  await child.signal(Signal.SIGCHLD)
  const second = await started(2)
  expect(worker.stopped).toBe(true)
  second.go()
  expect(await exit()).toMatchObject({ kind: "exited", code: CHANGED_EXIT })
}, 30_000)

test("a Worker that breaks during a handler is EIO, and the caller carries on", async () => {
  const { child, worker, output, returned, started, again, exit } = await waitingExec()
  await child.signal(Signal.SIGUSR2)
  await until(() => output.includes(Signal.SIGUSR2), "the handler")
  worker.go()
  await worker.answered
  worker.fail()
  await again()
  expect(await returned()).toBe(EIO)
  await again()
  const second = await started(2)
  second.go()
  expect(await exit()).toMatchObject({ kind: "exited", code: TARGET_EXIT })
}, 30_000)

test("a Worker that ends without a word during a handler is EIO", async () => {
  const { child, worker, output, returned, started, again, exit } = await waitingExec()
  await child.signal(Signal.SIGUSR2)
  await until(() => output.includes(Signal.SIGUSR2), "the handler")
  worker.go()
  await worker.answered
  await worker.vanish()
  await again()
  expect(await returned()).toBe(EIO)
  await again()
  const second = await started(2)
  second.go()
  expect(await exit()).toMatchObject({ kind: "exited", code: TARGET_EXIT })
}, 30_000)

test("a Worker that ends before it answers is EIO at once", async () => {
  const { worker, returned, charges } = await waitingExec()
  await worker.vanish()
  expect(await returned()).toBe(EIO)
  expect(charges()).toBe(1)
}, 30_000)

test("the exec after an EINTR waits until the old Worker has stopped", async () => {
  const { runtime, child, worker, returned, stoppedBefore, again, exit, started } =
    await waitingExec()
  const supervisor = await (await runtime.processes()).ready()
  const caller = Array.from(supervisor.table.values()).find((record) => record.replacement)
  if (!caller || caller.keptImages) throw new Error("expected the first exec to be pending")
  const images = new ObservedImages()
  caller.keptImages = images
  const stop = holdStop(worker)
  await child.signal(Signal.SIGINT)
  expect(await returned()).toBe(EINTR)
  await again()
  // From here on, only the old Worker's stop lets the second one start.
  await images.retry.promise
  stop.resolve()
  const second = await started(2)
  expect(stoppedBefore).toEqual([[], [true]])
  second.go()
  expect(await exit()).toMatchObject({ kind: "exited", code: TARGET_EXIT })
}, 30_000)

test("a Worker that won't stop keeps its charge, but holds up neither exec nor exit", async () => {
  const { child, worker, returned, started, again, exit, targetCharges } = await waitingExec()
  const stop = holdStop(worker)
  await child.signal(Signal.SIGINT)
  expect(await returned()).toBe(EINTR)
  await again()
  const second = await started(2)
  expect([worker.stopped, targetCharges()]).toEqual([false, 2])
  second.go()
  expect(await exit()).toMatchObject({ kind: "exited", code: TARGET_EXIT })
  await until(() => targetCharges() === 1, "the second program's charge to end")
  expect(worker.stopped).toBe(false)
  stop.resolve()
  await until(() => targetCharges() === 0, "the first Worker's charge to end")
}, 30_000)

test("a refusal reaches the caller although the Worker won't stop", async () => {
  const { worker, returned, targetCharges } = await waitingExec()
  const stop = holdStop(worker)
  worker.refuse(ENOMEM)
  expect(await returned()).toBe(ENOMEM)
  expect([worker.stopped, targetCharges()]).toEqual([false, 1])
  stop.resolve()
  await until(() => targetCharges() === 0, "the charge to end")
}, 30_000)

test("a launch that fails before it has the Worker leaves the charge until the Worker ends", async () => {
  const { worker, notifications, exit, targetCharges } = await waitingExec()
  const stop = holdStop(worker)
  notifications.refused = true
  worker.go()
  expect(await exit()).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
  expect([worker.stopped, targetCharges()]).toEqual([false, 1])
  stop.resolve()
  await until(() => targetCharges() === 0, "the charge to end")
  // This is past the point where the caller could get an errno, so the runtime reports it.
  expect(reports.mock.calls.map(([, error]) => error)).toEqual([LAUNCH_REFUSED])
  reports.mockClear()
}, 30_000)

test("released Workers leave no results behind", async () => {
  const images = new KeptImages()
  const image = { ready: async () => {}, runs: () => true, stop: async () => {} }
  for (const call of ["1", "2", "3"]) {
    images.keep(call, image)
    images.release(call)
  }
  expect(await images.released()).toBeUndefined()
})

test("an exec that returns EINTR stops the Worker it started", async () => {
  const { child, worker, returned, charges } = await waitingExec()
  await child.signal(Signal.SIGINT)
  expect(await returned()).toBe(EINTR)
  await until(() => worker.stopped, "the Worker to stop")
  await until(() => charges() === 1, "the charge to end")
}, 30_000)

const ends = {
  SIGKILL: { signal: Signal.SIGKILL, exit: { kind: "signaled", code: Signal.SIGKILL } },
  "a fatal signal": { signal: Signal.SIGTERM, exit: { kind: "signaled", code: Signal.SIGTERM } },
  "a handler that exits": { signal: Signal.SIGUSR1, exit: { kind: "exited", code: HANDLER_EXIT } },
} as const
for (const [end, { signal, exit: expected }] of Object.entries(ends))
  test(`${end} ends the process and the Worker its exec started`, async () => {
    const { child, worker, charges, exit } = await waitingExec()
    await child.signal(signal)
    expect(await exit()).toMatchObject(expected)
    await until(() => worker.stopped, "the Worker to stop")
    await until(() => charges() === 0, "the charges to end")
  }, 30_000)

test("SIGKILL during a handler ends the Worker that waits for the next attempt", async () => {
  const { child, worker, output, charges, exit } = await waitingExec()
  await child.signal(Signal.SIGUSR2)
  await until(() => output.includes(Signal.SIGUSR2), "the handler")
  expect(worker.stopped).toBe(false)
  await child.signal(Signal.SIGKILL)
  expect(await exit()).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
  await until(() => worker.stopped, "the Worker to stop")
  await until(() => charges() === 0, "the charges to end")
}, 30_000)

test("the end of the page ends the Worker and its charge", async () => {
  const { runtime, worker, charges } = await waitingExec()
  await runtime.dispose()
  // Disposal joined the new program's Worker. The engine reports the caller's own end later.
  expect(worker.stopped).toBe(true)
  expect(charges()).toBeLessThan(2)
  await until(() => charges() === 0, "the charges to end")
}, 30_000)

test("a Worker that never answers is EIO after a while, and its charge ends once", async () => {
  const module = new WebAssembly.Module(await exits(TARGET_EXIT))
  const worker = new HeldPreloadWorker(() => {})
  const settled: (boolean | undefined)[] = []
  const charge = { stopped: (proven?: boolean) => void settled.push(proven) }
  const ticket = { launched: () => charge } as unknown as ConstructorParameters<
    typeof PreloadedImage
  >[1]
  const image = new PreloadedImage(module, ticket, worker, () => {}, TIMER_MS)
  expect(await image.ready().catch((error: { errno?: number }) => error.errno)).toBe(EIO)
  await image.stop()
  await image.stop()
  expect([worker.stopped, settled]).toEqual([true, [true]])
}, 30_000)

test("a program with a start section runs nothing before its own start", async () => {
  const bytes = await compileWat(
    "start-section",
    `(module (import "host" "check" (func $check)) (memory (export "memory") 1)
      (func $start (call $check) (i32.store8 (i32.const 0) (i32.const 1))) (start $start))`,
  )
  // Admitted start sections ask the host first. Without a process there is nobody to answer, so
  // the normal start gets a new instance.
  expect(holdGuest(new WebAssembly.Module(bytes))).toBe(0)
  expect(enterHeldGuest({ host: { check: () => {} } })).toBeUndefined()
})

test("a missing import is left to the engine's own message", async () => {
  const bytes = await compileWat("missing", `(module (import "host" "missing" (func)))`)
  expect(holdGuest(new WebAssembly.Module(bytes))).toBe(0)
  expect(enterHeldGuest({ host: {} })).toBeUndefined()
})

test("an instance that caught the error of an early host call is dropped", async () => {
  const bytes = await compileWat(
    "caught",
    `(module (import "host" "check" (func $check)) (memory (export "memory") 1)
      (func $start (block $caught (try_table (catch_all $caught) (call $check)))) (start $start))`,
  )
  expect(holdGuest(new WebAssembly.Module(bytes))).toBe(0)
  expect(enterHeldGuest({ host: { check: () => {} } })).toBeUndefined()
})

test("a start section that runs out of stack is not reported as ENOMEM", async () => {
  const bytes = await compileWat(
    "start-overflow",
    `(module (memory (export "memory") 1) (func $recurse (call $recurse)) (start $recurse))`,
  )
  expect(holdGuest(new WebAssembly.Module(bytes))).toBe(0)
  expect(enterHeldGuest({})).toBeUndefined()
})
