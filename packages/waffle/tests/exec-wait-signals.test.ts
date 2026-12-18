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
const handles = (signal: number, flags: number = DispatchFlags.NONE): Handled => ({ signal, flags })

/**
 * Handles `handled`, then execs a program that is not downloaded yet. Its handler reports on stdout.
 * Exits with HANDLED_EXIT if the exec returned EINTR.
 */
function execGuest(handled: readonly Handled[]) {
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
      (import "runtime_proc" "claim_signal" (func $claim (param i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 1024) "${REQUEST_WAT}")
      (data (i32.const 200) "${REPORT}")
      (func (export "__waffle_signal_dispatch") (result i32)
        (local $claimed i32)
        (local.set $claimed (call $claim (i32.const 64)))
        (if (i32.eqz (local.get $claimed)) (then (return (i32.const ${DispatchFlags.NONE}))))
        (i32.store (i32.const 100) (i32.const 200))
        (i32.store (i32.const 104) (i32.const ${REPORT.length}))
        (drop (call $fd_write (i32.const 1) (i32.const 100) (i32.const 1) (i32.const 108)))
        ${flags.join("")}
        (i32.const ${DispatchFlags.RAN}))
      (func (export "_start")
        ${install.join("\n        ")}
        (if (i32.eq (call $exec (i32.const 1024) (i32.const ${REQUEST.length})) (i32.const -${EINTR}))
          (then (call $proc_exit (i32.const ${HANDLED_EXIT}))))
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

/** A guest whose exec waits for a download that ends only when the test says so. */
async function waitingExec(handled: readonly Handled[]) {
  const runtime = createPreview1Runtime()
  cleanup.push(() => runtime.dispose())
  await runtime.filesystem.ready()
  const source = await execGuest(handled)
  const arrived = await arrivedProgram
  await runtime.filesystem.mkdirp("/bin")
  await runtime.filesystem.mkdirp("/lazy")
  await runtime.filesystem.writeFile("/bin/execer", source, { mode: 0o755 })
  runtime.registerProgram("/bin/execer", { adapter: "preview1", source })
  const downloads: AbortSignal[] = []
  const requested = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  runtime.filesystem.registerLazyPaths({ paths: [TARGET] }, async (path, signal) => {
    downloads.push(signal)
    requested.resolve()
    const gone = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    )
    await Promise.race([finish.promise, gone])
    await runtime.filesystem.writeFile(path, arrived, { mode: 0o755 })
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
  return { runtime, child, downloads, finish: () => finish.resolve(), deliver, exit }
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
