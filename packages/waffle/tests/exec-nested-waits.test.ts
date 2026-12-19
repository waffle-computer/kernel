import { afterEach, expect, test } from "bun:test"
import { EINTR } from "../core/control/errno.js"
import { DispatchFlags, RuntimeSignalMode } from "../core/control/signal-restart.js"
import { type ExecWaitHost, execThroughSignals } from "../proc/abi/exec-wait.js"
import { Signal } from "../proc/types.js"
import { ARRIVED_EXIT, lazyProgram, sleepingProgram, until } from "./fixtures/lazy-exec.js"
import { compileWat, createPreview1Runtime } from "./fixtures/preview1-runtime.js"

// A signal handler that calls `exec` itself, while the `exec` it interrupted still waits for its own
// download. Each call keeps its own.

const OUTER = "/lazy/outer"
const INNER = "/lazy/inner"
const MISSING = "/bin/missing"
const HANDLER_EXIT = 9
const INTERRUPTED_EXIT = 7
const REFUSED_EXIT = 4
const ROUNDS = 3

/** What each signal's handler does. `SIGCHLD`'s does nothing. */
const NEST = Signal.SIGUSR1
const TRY_MISSING = Signal.SIGUSR2
const EXIT = Signal.SIGURG
const RETARGET = Signal.SIGALRM
const HANDLED = [Signal.SIGCHLD, NEST, TRY_MISSING, EXIT, RETARGET]

const request = (executable: string) =>
  JSON.stringify({ executable, argv: [executable], env: {}, cwd: "/", fds: [] })
const REQUESTS = { [OUTER]: 1024, [INNER]: 2048, [MISSING]: 3072 } as const
const exec = (path: keyof typeof REQUESTS) =>
  `(call $exec (i32.const ${REQUESTS[path]}) (i32.const ${request(path).length}))`
/** The waiting call reads its request again after the handler. Both paths have the same length. */
const askForInner = `(memory.copy (i32.const ${REQUESTS[OUTER]}) (i32.const ${REQUESTS[INNER]})
        (i32.const ${request(INNER).length}))`
const data = Object.entries(REQUESTS).map(
  ([path, at]) => `(data (i32.const ${at}) "${request(path).replaceAll('"', '\\"')}")`,
)
const when = (signal: number, action: string) =>
  `(if (i32.eq (local.get $claimed) (i32.const ${signal})) (then ${action}))`

/**
 * Waits in `exec` for OUTER. Every handler first writes its signal's number to stdout, as one byte,
 * and lets other handlers nest, as libc does.
 */
const guest = compileWat(
  "nested-exec.wat",
  `(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (import "runtime_proc" "claim_signal" (func $claim (param i32) (result i32)))
    (memory (export "memory") 1)
    ${data.join("\n    ")}
    (func (export "__waffle_signal_dispatch") (result i32)
      (local $claimed i32)
      (local.set $claimed (call $claim (i32.const 64)))
      (if (i32.eqz (local.get $claimed)) (then (return (i32.const ${DispatchFlags.NONE}))))
      (i32.store8 (i32.const 200) (local.get $claimed))
      (i32.store (i32.const 100) (i32.const 200))
      (i32.store (i32.const 104) (i32.const 1))
      (drop (call $fd_write (i32.const 1) (i32.const 100) (i32.const 1) (i32.const 108)))
      (drop (call $signal (i32.const 0) (i32.const ${RuntimeSignalMode.CRITICAL_EXIT})))
      ${when(NEST, `(drop ${exec(INNER)})`)}
      ${when(TRY_MISSING, `(drop ${exec(MISSING)})`)}
      ${when(EXIT, `(call $proc_exit (i32.const ${HANDLER_EXIT}))`)}
      ${when(RETARGET, askForInner)}
      (i32.const ${DispatchFlags.RAN}))
    (func (export "_start")
      ${HANDLED.map(
        (signal) =>
          `(drop (call $signal (i32.const ${signal}) (i32.const ${RuntimeSignalMode.HANDLE})))`,
      ).join("\n      ")}
      (if (i32.eq ${exec(OUTER)} (i32.const -${EINTR}))
        (then (call $proc_exit (i32.const ${INTERRUPTED_EXIT}))))
      (call $proc_exit (i32.const ${REFUSED_EXIT}))))`,
)

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

/** The guest in its first `exec`. */
async function waitingGuest(innerProgram?: typeof sleepingProgram) {
  const runtime = createPreview1Runtime()
  cleanup.push(() => runtime.dispose())
  await runtime.filesystem.ready()
  const source = await guest
  await runtime.filesystem.mkdirp("/bin")
  await runtime.filesystem.mkdirp("/lazy")
  await runtime.filesystem.writeFile("/bin/nested", source, { mode: 0o755 })
  runtime.registerProgram("/bin/nested", { adapter: "preview1", source })
  const outer = await lazyProgram(runtime, OUTER)
  const inner = await lazyProgram(runtime, INNER, innerProgram)
  const ran: number[] = []
  const child = runtime.spawn("/bin/nested", [], {
    stdout: { onChunk: (chunk) => void ran.push(...chunk) },
  })
  await outer.requested
  /** Signals the guest and waits until the handler runs. */
  const deliver = async (signal: number) => {
    const before = ran.length
    await child.signal(signal)
    await until(() => ran.length > before, `the handler of signal ${signal}`)
  }
  const exit = async () => (await child.result).exit
  let ended = false
  void child.result.then(() => (ended = true))
  return {
    outer,
    inner,
    deliver,
    exit,
    running: () => !ended,
    kill: () => child.signal(Signal.SIGKILL),
  }
}

const aborted = ({ downloads }: { readonly downloads: readonly AbortSignal[] }) =>
  downloads.map((signal) => signal.aborted)

test("an exec in a handler keeps its own download through more signals", async () => {
  const { outer, inner, deliver, exit } = await waitingGuest()
  await deliver(NEST)
  await inner.requested
  for (let round = 0; round < ROUNDS; round++) await deliver(Signal.SIGCHLD)
  expect(aborted(inner)).toEqual([false])
  expect(aborted(outer)).toEqual([false])
  inner.finish()
  expect(await exit()).toMatchObject({ kind: "exited", code: ARRIVED_EXIT })
  expect([outer.downloads.length, inner.downloads.length]).toEqual([1, 1])
}, 30_000)

test("a program that a handler starts does not keep the outer call's download", async () => {
  const { outer, inner, deliver, running, kill, exit } = await waitingGuest(sleepingProgram)
  await deliver(NEST)
  await inner.requested
  expect(aborted(outer)).toEqual([false])
  inner.finish()
  // Nobody waits for the outer program any more, though its process runs on.
  await until(() => aborted(outer)[0]!, "the outer download to stop")
  expect(running()).toBe(true)
  await kill()
  expect(await exit()).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
}, 30_000)

test("an exec that fails in a handler leaves the outer download alone", async () => {
  const { outer, deliver, exit } = await waitingGuest()
  for (let round = 0; round < ROUNDS; round++) await deliver(TRY_MISSING)
  // Handlers nest, so this one can also run while the last `exec` of MISSING still waits.
  await deliver(Signal.SIGCHLD)
  expect(aborted(outer)).toEqual([false])
  outer.finish()
  expect(await exit()).toMatchObject({ kind: "exited", code: ARRIVED_EXIT })
  expect(outer.downloads.length).toBe(1)
}, 30_000)

test("so does one that was interrupted before it failed", async () => {
  const { outer, inner, deliver, exit } = await waitingGuest()
  await deliver(NEST)
  await inner.requested
  await deliver(Signal.SIGCHLD)
  inner.fail()
  await deliver(Signal.SIGCHLD)
  outer.finish()
  expect(await exit()).toMatchObject({ kind: "exited", code: ARRIVED_EXIT })
  expect(aborted(outer)).toEqual([false])
}, 30_000)

test("an exit in a handler lets every download go", async () => {
  const { outer, inner, deliver, exit } = await waitingGuest()
  await deliver(NEST)
  await inner.requested
  await deliver(Signal.SIGCHLD)
  await deliver(EXIT)
  expect(await exit()).toMatchObject({ kind: "exited", code: HANDLER_EXIT })
  await until(() => aborted(outer)[0]! && aborted(inner)[0]!, "both downloads to stop")
  expect([outer.downloads.length, inner.downloads.length]).toEqual([1, 1])
}, 30_000)

test("a kill stops the downloads of every nested exec", async () => {
  const { outer, inner, deliver, kill, exit } = await waitingGuest()
  await deliver(NEST)
  await inner.requested
  await deliver(Signal.SIGCHLD)
  expect([aborted(outer), aborted(inner)]).toEqual([[false], [false]])
  await kill()
  expect(await exit()).toMatchObject({ kind: "signaled", code: Signal.SIGKILL })
  await until(() => aborted(outer)[0]! && aborted(inner)[0]!, "both downloads to stop")
}, 30_000)

test("a handler that asks for another program drops the download of the old one", async () => {
  const { outer, inner, deliver, exit } = await waitingGuest()
  await deliver(RETARGET)
  await inner.requested
  await until(() => aborted(outer)[0]!, "the outer download to stop")
  expect(aborted(inner)).toEqual([false])
  inner.finish()
  expect(await exit()).toMatchObject({ kind: "exited", code: ARRIVED_EXIT })
}, 30_000)

test("a call that a handler leaves by an exception lets its own download go", () => {
  const jump = new Error("longjmp")
  const abandoned: number[] = []
  let calls = 0
  const host = {
    newCall: () => ++calls,
    abandon: (call: number) => void abandoned.push(call),
    afterJobControlAction: () => {
      throw jump
    },
  } as Partial<ExecWaitHost> as ExecWaitHost
  const interrupted = () => execThroughSignals(host, () => undefined)
  expect(interrupted).toThrow(jump)
  expect(abandoned).toEqual([1])
  // A nested call that gets its answer at once has kept nothing, and leaves the outer one's alone.
  expect(execThroughSignals(host, () => -EINTR)).toBe(-EINTR)
  expect(abandoned).toEqual([1])
})
