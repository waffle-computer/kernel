import { afterEach, expect, test } from "bun:test"
import { EINTR } from "../core/control/errno.js"
import { DispatchFlags, RuntimeSignalMode } from "../core/control/signal-restart.js"
import { Signal } from "../proc/types.js"
import { compileWat, createPreview1Runtime } from "./fixtures/preview1-runtime.js"

const TARGET = "/lazy/program"
const REQUEST = JSON.stringify({ executable: TARGET, argv: [TARGET], env: {}, cwd: "/", fds: [] })
const REQUEST_WAT = REQUEST.replaceAll('"', '\\"')
const HANDLED_EXIT = 7
const ARRIVED_EXIT = 47
/** Enough for a signal to wrongly end the wait. */
const KEPT_MS = 300
const HANG_CAP_MS = 10_000
const REPORT = "handled"

interface Handled {
  readonly signal: number
  readonly flags: number
}
const handles = (signal: number, flags: number = DispatchFlags.NONE): Handled => ({
  signal,
  flags,
})

/** The two calls of this process ABI that wait for a program's download. */
enum Call {
  EXEC = "exec",
  EXEC_ACCESS = "exec_access",
}
const CALL_WAT: Record<Call, string> = {
  [Call.EXEC]: `(call $exec (i32.const 1024) (i32.const ${REQUEST.length}))`,
  [Call.EXEC_ACCESS]: `(call $exec_access
    (i32.const 300) (i32.const ${TARGET.length}) (i32.const 0) (i32.const 0))`,
}

/** The name the guest exports its dispatcher by. The kernel doesn't know any other. */
enum Dispatcher {
  BOUND = "__waffle_signal_dispatch",
  NONE = "unknown_dispatch",
}

/**
 * Handles `handled`, then makes a call that waits for a program's download. Its handler reports on
 * stdout. Exits with HANDLED_EXIT if the call returned EINTR, with ARRIVED_EXIT if it found the
 * program.
 */
function waitingGuest(call: Call, handled: readonly Handled[], dispatcher: Dispatcher) {
  const install = handled.map(
    ({ signal }) =>
      `(drop (call $signal (i32.const ${signal}) (i32.const ${RuntimeSignalMode.HANDLE})))`,
  )
  const flags = handled.map(
    ({ signal, flags }) => `
        (if (i32.eq (local.get $claimed) (i32.const ${signal}))
          (then (return (i32.const ${DispatchFlags.RAN | flags}))))`,
  )
  return compileWat(
    "lazy-exec.wat",
    `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
      (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
      (import "runtime_proc" "exec_access"
        (func $exec_access (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "claim_signal" (func $claim (param i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 1024) "${REQUEST_WAT}")
      (data (i32.const 200) "${REPORT}")
      (data (i32.const 300) "${TARGET}")
      (func (export "${dispatcher}") (result i32)
        (local $claimed i32)
        (local.set $claimed (call $claim (i32.const 64)))
        (if (i32.eqz (local.get $claimed)) (then (return (i32.const ${DispatchFlags.NONE}))))
        (i32.store (i32.const 100) (i32.const 200))
        (i32.store (i32.const 104) (i32.const ${REPORT.length}))
        (drop (call $fd_write (i32.const 1) (i32.const 100) (i32.const 1) (i32.const 108)))
        ${flags.join("")}
        (i32.const ${DispatchFlags.RAN}))
      (func (export "_start")
        (local $result i32)
        ${install.join("\n        ")}
        (local.set $result ${CALL_WAT[call]})
        (if (i32.eq (local.get $result) (i32.const -${EINTR}))
          (then (call $proc_exit (i32.const ${HANDLED_EXIT}))))
        (if (i32.eqz (local.get $result)) (then (call $proc_exit (i32.const ${ARRIVED_EXIT}))))
        (call $proc_exit (i32.const 4))))`,
  )
}

const arrivedProgram = compileWat(
  "arrived.wat",
  `(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 1)
    (func (export "_start") (call $proc_exit (i32.const ${ARRIVED_EXIT}))))`,
)

/** A guest whose call waits for a download that ends only when the test says so. */
async function waitingExec(
  handled: readonly Handled[],
  call = Call.EXEC,
  dispatcher = Dispatcher.BOUND,
) {
  const runtime = createPreview1Runtime()
  cleanup.push(() => runtime.dispose())
  await runtime.filesystem.ready()
  const source = await waitingGuest(call, handled, dispatcher)
  const arrived = await arrivedProgram
  await runtime.filesystem.mkdirp("/bin")
  await runtime.filesystem.mkdirp("/lazy")
  await runtime.filesystem.writeFile("/bin/execer", source, { mode: 0o755 })
  runtime.registerProgram("/bin/execer", { adapter: "preview1", source })
  const downloads: AbortSignal[] = []
  const requested = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const arrival = Promise.withResolvers<void>()
  const wrapUp = Promise.withResolvers<void>()
  runtime.filesystem.registerLazyPaths({ paths: [TARGET] }, async (path, signal) => {
    downloads.push(signal)
    requested.resolve()
    const gone = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    )
    await Promise.race([finish.promise, gone])
    await runtime.filesystem.writeFile(path, arrived, { mode: 0o755 })
    arrival.resolve()
    await wrapUp.promise
  })
  let output = ""
  const child = runtime.spawn("/bin/execer", [], {
    stdout: { onChunk: (chunk) => void (output += new TextDecoder().decode(chunk)) },
  })
  await requested.promise
  /** Signals the guest and waits until its handler ran, during the download. */
  const deliver = async (signal: number) => {
    const before = output.length
    await child.signal(signal)
    await until(() => output.length > before, "the handler to run")
  }
  const exit = async () => (await child.result).exit
  /** The file arrives. The download itself ends with `wrapUp`. */
  const arrive = () => {
    finish.resolve()
    return arrival.promise
  }
  const end = () => {
    finish.resolve()
    wrapUp.resolve()
  }
  return { runtime, child, downloads, arrive, finish: end, deliver, exit }
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

async function until(probe: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + HANG_CAP_MS
  while (!probe()) {
    if (performance.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

for (const signal of [Signal.SIGINT, Signal.SIGTERM, Signal.SIGHUP, Signal.SIGQUIT])
  test(`handling signal ${signal} ends an exec that waits for a download`, async () => {
    const waiting = await waitingExec([handles(signal)])
    await waiting.deliver(signal)
    expect(await waiting.exit()).toMatchObject({ kind: "exited", code: HANDLED_EXIT })
    await until(() => waiting.downloads[0]!.aborted, "the download to stop")
    expect(waiting.downloads.length).toBe(1)
  }, 30_000)

test("a fatal signal ends the same exec", async () => {
  const waiting = await waitingExec([])
  await waiting.child.signal(Signal.SIGINT)
  expect(await waiting.exit()).toMatchObject({ kind: "signaled", code: Signal.SIGINT })
}, 30_000)

const unrelated = [
  Signal.SIGCHLD,
  Signal.SIGWINCH,
  Signal.SIGURG,
  Signal.SIGCONT,
  Signal.SIGALRM,
  Signal.SIGUSR1,
]
for (const signal of unrelated)
  test(`signal ${signal} runs its handler during the download, and the exec goes on`, async () => {
    const waiting = await waitingExec([handles(signal)])
    await waiting.deliver(signal)
    await waiting.deliver(signal)
    await Bun.sleep(KEPT_MS)
    expect(waiting.downloads.map(({ aborted }) => aborted)).toEqual([false])
    waiting.finish()
    expect(await waiting.exit()).toMatchObject({ kind: "exited", code: ARRIVED_EXIT })
    expect(waiting.downloads.length).toBe(1)
  }, 30_000)

test("SA_RESTART keeps an exec waiting through SIGINT", async () => {
  const waiting = await waitingExec([handles(Signal.SIGINT, DispatchFlags.SA_RESTART)])
  await waiting.deliver(Signal.SIGINT)
  waiting.finish()
  expect(await waiting.exit()).toMatchObject({ kind: "exited", code: ARRIVED_EXIT })
  expect(waiting.downloads.length).toBe(1)
}, 30_000)

test("SIGINT still ends an exec that went on after another signal", async () => {
  const waiting = await waitingExec([handles(Signal.SIGCHLD), handles(Signal.SIGINT)])
  await waiting.deliver(Signal.SIGCHLD)
  await waiting.deliver(Signal.SIGINT)
  expect(await waiting.exit()).toMatchObject({ kind: "exited", code: HANDLED_EXIT })
  await until(() => waiting.downloads[0]!.aborted, "the download to stop")
}, 30_000)

test("an exec that finds the file lets the download finish", async () => {
  const waiting = await waitingExec([handles(Signal.SIGCHLD)])
  await waiting.deliver(Signal.SIGCHLD)
  await waiting.arrive()
  // The exec may have found the file by itself. Then the new program ignores the signal.
  await waiting.child.signal(Signal.SIGCHLD)
  expect(await waiting.exit()).toMatchObject({ kind: "exited", code: ARRIVED_EXIT })
  expect(waiting.downloads.map(({ aborted }) => aborted)).toEqual([false])
  waiting.finish()
}, 30_000)

test("a download another process waits for outlives the exec that let go of it", async () => {
  const waiting = await waitingExec([handles(Signal.SIGINT)])
  const other = waiting.runtime.run(TARGET, [])
  await Bun.sleep(KEPT_MS)
  await waiting.deliver(Signal.SIGINT)
  expect(await waiting.exit()).toMatchObject({ kind: "exited", code: HANDLED_EXIT })
  await Bun.sleep(KEPT_MS)
  expect(waiting.downloads.map(({ aborted }) => aborted)).toEqual([false])
  waiting.finish()
  expect((await other).exit).toMatchObject({ kind: "exited", code: ARRIVED_EXIT })
}, 30_000)

const accessHandled = [handles(Signal.SIGCHLD), handles(Signal.SIGINT)]
test("exec_access goes on after SIGCHLD, with the same download", async () => {
  const waiting = await waitingExec(accessHandled, Call.EXEC_ACCESS)
  await waiting.deliver(Signal.SIGCHLD)
  await Bun.sleep(KEPT_MS)
  waiting.finish()
  expect(await waiting.exit()).toMatchObject({ kind: "exited", code: ARRIVED_EXIT })
  expect(waiting.downloads.length).toBe(1)
}, 30_000)

test("handling SIGINT ends exec_access", async () => {
  const waiting = await waitingExec(accessHandled, Call.EXEC_ACCESS)
  await waiting.deliver(Signal.SIGINT)
  expect(await waiting.exit()).toMatchObject({ kind: "exited", code: HANDLED_EXIT })
}, 30_000)

for (const call of [Call.EXEC, Call.EXEC_ACCESS])
  test(`a guest that runs no handlers leaves ${call} only for a signal that asks it to end`, async () => {
    const waiting = await waitingExec(accessHandled, call, Dispatcher.NONE)
    await waiting.child.signal(Signal.SIGCHLD)
    await Bun.sleep(KEPT_MS)
    expect(waiting.downloads.map(({ aborted }) => aborted)).toEqual([false])
    await waiting.child.signal(Signal.SIGINT)
    expect(await waiting.exit()).toMatchObject({ kind: "exited", code: HANDLED_EXIT })
  }, 30_000)
