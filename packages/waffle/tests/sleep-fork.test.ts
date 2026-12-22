import { afterEach, expect, test } from "bun:test"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import { SLEEP_YIELD_RC } from "../core/control/sleep.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import { WasmForkImport, WasmSleepImport } from "../memory/wasm-format.js"
import { ProcessExitKind, WaitIdOptions, WaitIdType } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SleepObserver, sleepPlatform, SLEPT, WOKE } from "./sleep-observer.js"
import { SLEEP_ARENA } from "./sleep-worker-fixture.js"

useGlobalWorkerRestore(afterEach)

const At = { READ: 256, WRITE: 264, COUNT: 280, INFO: 320, FDSTAT: 384, TEXT: 448, LINE: 512 }
const SI_STATUS = 8
const FDSTAT_FLAGS = 2
const CHILD_TEXT = "from the child"
const CHILD_CODE = 7
/** A refused fork exits with this plus its error number, so the failure names itself. */
const FORK_FAILED = 100

const check = (value: string, expected: number, code: number) =>
  `(if (i32.ne ${value} (i32.const ${expected})) (then (call $exit (i32.const ${code}))))`
const setFlags = (flags: number, code: number) =>
  check(`(call $set_flags (i32.const 0) (i32.const ${flags}))`, 0, code)
const critical = (mode: number) => `(drop (call $signal (i32.const 0) (i32.const ${mode})))`

/** Reads a line, then forks. The child changes a flag of the shared terminal and writes to it. */
async function forkingReader() {
  const arena = `(i32.const ${SLEEP_ARENA}) (i32.const ${abi.static_arena.bytes})`
  const bytes = await compileWat(
    "sleep-fork.wat",
    `(module
      (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.READ}" (func $read (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.RESERVE}" (func $sleep (param i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.RESUME}" (func $woke (result i32)))
      (import "runtime_proc" "${WasmForkImport.Reserve}" (func $reserve (result i32)))
      (import "runtime_proc" "${WasmForkImport.Resume}" (func $resume (result i32)))
      (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
      (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_fdstat_get" (func $fdstat (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "fd_fdstat_set_flags" (func $set_flags (param i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      (memory (export "memory") 2 4)
      (global $ref funcref (ref.null func))
      (data (i32.const ${At.READ}) "\\00\\02\\00\\00\\07\\00\\00\\00")
      (data (i32.const ${At.WRITE}) "\\c0\\01\\00\\00\\${CHILD_TEXT.length.toString(16).padStart(2, "0")}\\00\\00\\00")
      (data (i32.const ${At.TEXT}) "${CHILD_TEXT}")
      (func $fork (result i32) (local $pid i32)
        (local.set $pid (call $reserve))
        (if (local.get $pid) (then (return (local.get $pid))))
        ${critical(RuntimeSignalMode.CRITICAL_ENTER)}
        (drop (call $suspend ${arena}))
        (local.set $pid (call $resume))
        ${critical(RuntimeSignalMode.CRITICAL_EXIT)}
        (local.get $pid))
      (func (export "_start") (local $rc i32)
        ;; An immutable reference global keeps the rewind copy in this module.
        (drop (global.get $ref))
        (block $line (loop $again
          (local.set $rc (call $read (i32.const 0) (i32.const ${At.READ}) (i32.const 1) (i32.const ${At.COUNT})))
          (br_if $line (i32.eqz (local.get $rc)))
          ${check("(local.get $rc)", SLEEP_YIELD_RC, 11)}
          ${check(`(call $sleep ${arena})`, 0, 12)}
          (drop (call $suspend ${arena}))
          ${check("(call $woke)", 0, 13)}
          (br $again)))
        (local.set $rc (call $fork))
        (if (i32.lt_s (local.get $rc) (i32.const 0))
          (then (call $exit (i32.sub (i32.const ${FORK_FAILED}) (local.get $rc)))))
        (if (i32.eqz (local.get $rc)) (then
          ${setFlags(FDFLAG_NONBLOCK, 21)}
          ${check(`(call $write (i32.const 1) (i32.const ${At.WRITE}) (i32.const 1) (i32.const ${At.COUNT}))`, 0, 22)}
          (call $exit (i32.const ${CHILD_CODE}))))
        ${check(`(call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $rc) (i32.const ${WaitIdOptions.WEXITED}) (i32.const ${At.INFO}))`, 0, 31)}
        ${check(`(i32.load (i32.const ${At.INFO + SI_STATUS}))`, CHILD_CODE, 32)}
        ${check(`(call $fdstat (i32.const 0) (i32.const ${At.FDSTAT}))`, 0, 33)}
        ${check(`(i32.load16_u (i32.const ${At.FDSTAT + FDSTAT_FLAGS}))`, FDFLAG_NONBLOCK, 34)}
        ${setFlags(0, 35)}
        (call $exit (i32.load8_u (i32.const ${At.LINE})))))`,
  )
  const prepare = await loadWafflify()
  return prepare(bytes, InterruptProfile.Ordinary)
}

async function outputWith(output: ReadableStream<Uint8Array>, expected: string) {
  const decoder = new TextDecoder()
  let text = ""
  for await (const chunk of output) {
    text += decoder.decode(chunk, { stream: true })
    if (text.includes(expected)) return
  }
  throw new Error(`The terminal closed after ${JSON.stringify(text)}`)
}

async function forkAfterRead(sleeps: boolean) {
  const prepared = await forkingReader()
  const path = "/bin/sleep-fork"
  await withIsolatedLedger(sleepPlatform, async () => {
    const probe = new SleepObserver()
    const runtime = createRuntime({
      sharedMemory: sleepPlatform,
      filesystem: { storage: "memory" },
    })
    try {
      const program = { path, source: async () => prepared.bytes, prepared: prepared.receipt }
      await installPrograms(runtime, [
        defineProgramPackage({ name: "sleep-fork", programs: [program] }),
      ])
      const terminal = runtime.openTerminal()
      const input = new TextEncoder().encode("K\n")
      if (!sleeps) expect(terminal.write(input)).toBe(input.length)
      const command = runtime.spawn(path, [], { terminal })
      if (sleeps) {
        await probe.settled(1, command.result)
        expect(terminal.write(input)).toBe(input.length)
      }
      const { exit } = await bounded(command.result, 30_000, "fork")
      expect(exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: input[0] })
      await bounded(outputWith(terminal.output, CHILD_TEXT), 30_000, "output of the child")
      expect(probe.trace).toEqual(sleeps ? SLEPT.concat(WOKE) : [])
    } finally {
      probe.restore()
      await runtime.dispose()
    }
  })
}

test(
  "a process that never slept forks a child sharing its terminal",
  () => forkAfterRead(false),
  90_000,
)
test(
  "a process woken by input forks a child sharing its terminal",
  () => forkAfterRead(true),
  90_000,
)
