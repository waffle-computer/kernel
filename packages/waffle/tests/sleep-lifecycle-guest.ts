import { RebootCommand } from "../core/control/boot-types.js"
import { EAGAIN, ECHILD } from "../core/control/errno.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import { SLEEP_YIELD_RC } from "../core/control/sleep.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { O_CREAT } from "../core/wasi/preview1-flags.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import { WasmSleepImport } from "../memory/wasm-format.js"
import { SigchldCode } from "../proc/directory/admission.js"
import { OwnerPageType } from "../proc/owner/message-types.js"
import type { OwnerPageMessage } from "../proc/owner/service.js"
import { Signal, WaitIdOptions, WaitIdType } from "../proc/types.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { swapGlobalWorker } from "./helpers/test-worker.js"

export const SLEEPER_PATH = "/bin/lock-sleeper"
export const LAUNCHER_PATH = "/bin/launcher"
export const LOCK_FILE = "lock"
/** The test writes it once the sleeper's last image has settled. */
export const GO_FILE = "go"
/** The supervisor creates it once the sleeper has stopped; the test answers with `TYPED_FILE`. */
export const STOPPED_FILE = "stopped"
export const TYPED_FILE = "typed"

const ROOT_FD = 3
/** LOCK_EX | LOCK_NB of `flock(2)`. */
const TRY_FLOCK = 6
/** The `fd_lock` command and type of `fcntl(F_SETLK, F_WRLCK)`. */
const SET_LOCK = 1
const WRITE_LOCK = 1
const RIGHTS = RIGHT_FD_READ | RIGHT_FD_WRITE

const At = {
  LOCK_NAME: 16,
  GO_NAME: 32,
  OPENED: 48,
  INFO: 64,
  LOCK_INFO: 128,
  STOPPED_NAME: 192,
  TYPED_NAME: 208,
  CLOCK: 256,
  EVENT: 320,
  COUNT: 384,
  IOVEC: 400,
  BUFFER: 512,
  ARENA: 1024,
  SPAWN: 1024,
} as const

const openWat = `(func $open (param $name i32) (param $length i32) (param $flags i32) (result i32)
  (call $path_open (i32.const ${ROOT_FD}) (i32.const 0) (local.get $name) (local.get $length)
    (local.get $flags) (i64.const ${RIGHTS}) (i64.const 0) (i32.const 0) (i32.const ${At.OPENED})))`

const lockImports = `
  (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "runtime_fs" "fd_flock" (func $flock (param i32 i32) (result i32)))
  (import "runtime_fs" "fd_lock" (func $lock (param i32 i32 i32 i32 i64 i64 i32) (result i32)))`

/** Exits with `code` unless `value` is `expected`, so a failed step names itself. */
function check(value: string, expected: number, code: number) {
  return `(if (i32.ne ${value} (i32.const ${expected})) (then (call $exit (i32.const ${code}))))`
}

function open(at: number, name: string, flags = 0) {
  return `(call $open (i32.const ${at}) (i32.const ${name.length}) (i32.const ${flags}))`
}

const lockFile = open(At.LOCK_NAME, LOCK_FILE)
const tryFlock = `(call $flock (i32.load (i32.const ${At.OPENED})) (i32.const ${TRY_FLOCK}))`
const tryFcntl = `(call $lock (i32.load (i32.const ${At.OPENED})) (i32.const ${SET_LOCK})
  (i32.const ${WRITE_LOCK}) (i32.const 0) (i64.const 0) (i64.const 0) (i32.const ${At.LOCK_INFO}))`

/** Takes both kinds of exclusive lock, then reads its terminal through the sleeping read. */
export async function prepareLockSleeper() {
  const arena = `(i32.const ${At.ARENA}) (i32.const ${abi.static_arena.bytes})`
  const bytes = await compileWat(
    "lock-sleeper.wat",
    `(module ${lockImports}
      (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.READ}" (func $read (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.RESERVE}" (func $reserve (param i32 i32) (result i32)))
      (import "runtime_proc" "${WasmSleepImport.RESUME}" (func $resume (result i32)))
      (memory (export "memory") 2 4)
      (global $ref funcref (ref.null func))
      (data (i32.const ${At.LOCK_NAME}) "${LOCK_FILE}")
      ${openWat}
      (func (export "_start") (local $rc i32)
        ;; An immutable reference global keeps the rewind copy in this module.
        (drop (global.get $ref))
        ${check(lockFile, 0, 101)}
        ${check(tryFlock, 0, 102)}
        ${check(tryFcntl, 0, 103)}
        (i32.store (i32.const ${At.IOVEC}) (i32.const ${At.BUFFER}))
        (i32.store (i32.const ${At.IOVEC + 4}) (i32.const 8))
        (loop $again
          (local.set $rc (call $read (i32.const 0) (i32.const ${At.IOVEC}) (i32.const 1) (i32.const ${At.COUNT})))
          (if (i32.eqz (local.get $rc)) (then (call $exit (i32.const 0))))
          ${check("(local.get $rc)", SLEEP_YIELD_RC, 104)}
          ${check(`(call $reserve ${arena})`, 0, 105)}
          (drop (call $suspend ${arena}))
          ${check("(call $resume)", 0, 106)}
          (br $again))))`,
  )
  const prepare = await loadWafflify()
  return prepare(bytes, InterruptProfile.Ordinary)
}

/** Every step reads `$child`, the sleeper's PID. */
export const Step = {
  IGNORE_SIGCHLD: check(
    `(call $signal (i32.const ${Signal.SIGCHLD}) (i32.const ${RuntimeSignalMode.IGNORE}))`,
    0,
    11,
  ),
  SPAWN: `(local.set $child (call $spawn (i32.const ${At.SPAWN}) (global.get $request)))
    (if (i32.le_s (local.get $child) (i32.const 0)) (then (call $exit (i32.const 12))))`,
  /** The launcher's exit status is the PID of the orphan it left behind. */
  ADOPT: `${waitFor(WaitIdOptions.WEXITED, 13)}
    ${check(info("code"), SigchldCode.CLD_EXITED, 14)}
    (local.set $child ${info("status")})`,
  AWAIT_SLEEP: awaitFile(At.GO_NAME, GO_FILE),
  TELL_STOPPED: check(open(At.STOPPED_NAME, STOPPED_FILE, O_CREAT), 0, 25),
  AWAIT_TYPED: awaitFile(At.TYPED_NAME, TYPED_FILE),
  /** Every step that opens a file replaces the descriptor the lock steps use. */
  OPEN_LOCK: check(lockFile, 0, 15),
  LOCKS_HELD: `${check(tryFlock, EAGAIN, 16)} ${check(tryFcntl, EAGAIN, 17)}`,
  LOCKS_FREE: `${check(tryFlock, 0, 18)} ${check(tryFcntl, 0, 19)}`,
  NO_CHILD: check(wait(WaitIdOptions.WEXITED), -ECHILD, 20),
  EXIT_WITH_CHILD: "(call $exit (local.get $child))",
  EXIT: "(call $exit (i32.const 0))",
  POWER_OFF: `(drop (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})))`,
  IDLE: `(loop $idle
    (i64.store (i32.const ${At.CLOCK + 24}) (i64.const 1000000000))
    (drop (call $poll (i32.const ${At.CLOCK}) (i32.const ${At.EVENT}) (i32.const 1) (i32.const ${At.COUNT})))
    (br $idle))`,
} as const

function awaitFile(at: number, name: string) {
  return `(loop $wait
    (i32.store (i32.const ${At.CLOCK + 16}) (i32.const 1))
    (i64.store (i32.const ${At.CLOCK + 24}) (i64.const 5000000))
    (drop (call $poll (i32.const ${At.CLOCK}) (i32.const ${At.EVENT}) (i32.const 1) (i32.const ${At.COUNT})))
    (br_if $wait ${open(at, name)}))`
}

function wait(options: number) {
  return `(call $waitid (i32.const ${WaitIdType.P_PID}) (local.get $child) (i32.const ${options}) (i32.const ${At.INFO}))`
}

function waitFor(options: number, code: number) {
  return check(wait(options), 0, code)
}

function info(field: "code" | "status") {
  return `(i32.load (i32.const ${field === "code" ? At.INFO + 4 : At.INFO + 8}))`
}

export function sendStep(signal: number) {
  return check(`(call $kill (local.get $child) (i32.const ${signal}))`, 0, 21)
}

/** One `waitid` that must report exactly `reported`. */
export function waitStep(options: number, reported: number, status: number) {
  return `${waitFor(options, 22)}
    ${check(info("code"), reported, 23)}
    ${check(info("status"), status, 24)}`
}

/** A program that runs `steps` and may spawn `child` with its own standard input. */
export function supervisorWat(child: string, steps: readonly string[]): Promise<Uint8Array> {
  const request = JSON.stringify({
    executable: child,
    argv: [child],
    env: {},
    cwd: "/",
    job: -1,
    fds: [{ child: 0, parent: 0 }],
  })
  return compileWat(
    "supervisor.wat",
    `(module ${lockImports}
      (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
      (import "runtime_proc" "kill" (func $kill (param i32 i32) (result i32)))
      (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
      (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
      (memory (export "memory") 1)
      (global $request i32 (i32.const ${request.length}))
      (data (i32.const ${At.LOCK_NAME}) "${LOCK_FILE}")
      (data (i32.const ${At.GO_NAME}) "${GO_FILE}")
      (data (i32.const ${At.STOPPED_NAME}) "${STOPPED_FILE}")
      (data (i32.const ${At.TYPED_NAME}) "${TYPED_FILE}")
      (data (i32.const ${At.SPAWN}) "${request.replaceAll('"', '\\"')}")
      ${openWat}
      (func (export "_start") (local $child i32)
        ${steps.join("\n")}))`,
  )
}

/** Watches the runtime's own process owner; no adapter sees the process service. */
export function observeOwner() {
  const settled = Promise.withResolvers<void>()
  const trace: OwnerPageMessage["type"][] = []
  let source: number | undefined
  function observe({ data }: MessageEvent<OwnerPageMessage>) {
    trace.push(data.type)
    if (data.type === OwnerPageType.SLEEP_COMMITTED) source = data.joinKey.sourceImageKey
    if (data.type === OwnerPageType.IMAGE_SETTLED && data.key === source) settled.resolve()
  }
  const restore = swapGlobalWorker(
    class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        if (options?.name === "waffle-process-owner") this.addEventListener("message", observe)
      }
    },
  )
  return { trace, asleep: settled.promise, restore }
}
