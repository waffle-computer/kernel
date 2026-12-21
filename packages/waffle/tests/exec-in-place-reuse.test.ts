import { afterEach, expect, test } from "bun:test"
import { isInPlaceTargetEligible } from "../browser/process-broker/exec/in-place.js"
import { NOTIFICATION_STATE_BYTES } from "../browser/notification-relay.js"
import { workerCompletionMessage, workerFinishResult } from "../browser/worker/completion.js"
import { IMAGE_PRELOAD, MAIN_PRELOAD } from "../browser/worker/preload.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { EBADF, ENOMEM } from "../core/control/errno.js"
import { allocateSharedControl } from "../memory/control.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  SharedMemoryLedger,
  type SharedMemoryPlatform,
} from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"
import { isFailedAllocation } from "../proc/intrinsics.js"
import { OWNER_BODY_MAX_BYTES } from "../proc/owner/lane.js"
import { ProcessExitKind, WaitIdOptions, WaitIdType } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime, createRuntimeWith } from "../runtime.js"
import { ExecutionKind } from "../proc/registry.js"
import { until } from "./fixtures/lazy-exec.js"
import {
  flushMicrotasks,
  RuntimeQuotaHarness,
  type TrackedRealWorker,
} from "./fixtures/main-spare-harness.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { guestModule, spawnImport } from "./threads-guest-module.js"

useGlobalWorkerRestore(afterEach)

const TARGET_EXIT = 42
const RETURNED_MARKER = 128
const BOUNDED_COUNTS = Object.freeze({
  fixedBuffer: true,
  sharedMemory: true,
  privateMemory: true,
})
const TEXT_DECODER = new TextDecoder()

function isPreloadMessage(message: unknown, type: string): boolean {
  return (
    typeof message === "object" &&
    message !== null &&
    "type" in message &&
    (message as { type?: unknown }).type === type
  )
}

function bootstrapPostCount(entry: TrackedRealWorker): number {
  return entry.posted.filter(
    (message) =>
      !isPreloadMessage(message, MAIN_PRELOAD) && !isPreloadMessage(message, IMAGE_PRELOAD),
  ).length
}

function imagePreloadCount(harness: RuntimeQuotaHarness): number {
  let count = 0
  for (const entry of harness.countedWorkers("waffle-preview1")) {
    for (const message of entry.posted) {
      if (isPreloadMessage(message, IMAGE_PRELOAD)) count++
    }
  }
  return count
}

function encodeExecJson(payload: Record<string, unknown>): string {
  return JSON.stringify(payload).replaceAll('"', "\\22")
}

function makeExitsProgram(name: string, pagesCount: number, exitCode: number, output = "") {
  const outputSegment = output ? `(data (i32.const 256) "${output}")` : ""
  const writeOutput = output
    ? `(i32.store (i32.const 16) (i32.const 256))
       (i32.store (i32.const 20) (i32.const ${output.length}))
       (drop (call $fd_write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24)))`
    : ""
  return compileWat(
    name,
    `(module
      (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (memory (export "memory") ${pagesCount} ${pagesCount})
      ${outputSegment}
      (func (export "_start")
        ${writeOutput}
        (call $proc_exit (i32.const ${exitCode}))))`,
  )
}

const TARGET_PROGRAM = await makeExitsProgram("in-place-target.wat", 1, TARGET_EXIT, "reused-ok")
const OVER_CAP_TARGET = await makeExitsProgram("in-place-257.wat", 257, TARGET_EXIT, "big-ok")
const ZERO_MEM_TARGET = await compileWat(
  "in-place-zero-mem.wat",
  `(module
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (func (export "_start") (call $proc_exit (i32.const ${TARGET_EXIT}))))`,
)
const SHARED_TARGET = guestModule({ imports: [spawnImport], initial: [] })
const NATIVE_REFUSAL_TARGET = await compileWat(
  "in-place-native-refusal.wat",
  `(module
    (memory (export "memory") 1 1)
    (table 536870912 funcref)
    (func (export "_start")))`,
)

const SIMPLE_EXEC_REQ = JSON.stringify({
  executable: "/bin/target",
  argv: ["/bin/target"],
  env: {},
  cwd: "/",
  fds: [],
  exactDescriptors: true,
})
const SIMPLE_EXEC_CALLER = await compileWat(
  "in-place-simple-caller.wat",
  `(module
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 64) "${encodeExecJson(JSON.parse(SIMPLE_EXEC_REQ))}")
    (func (export "_start")
      (drop (call $exec (i32.const 64) (i32.const ${SIMPLE_EXEC_REQ.length})))
      unreachable))`,
)

const WAIT_STDIN_PROGRAM = await compileWat(
  "in-place-wait-stdin.wat",
  `(module
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 1 1)
    (func (export "_start")
      (i32.store (i32.const 16) (i32.const 64))
      (i32.store (i32.const 20) (i32.const 1))
      (drop (call $fd_read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 24)))
      (call $proc_exit (i32.const 0))))`,
)

const HOLD_READY_PROGRAM = await compileWat(
  "in-place-hold-ready.wat",
  `(module
    (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 128) "tmp/hold-ready")
    (func (export "_start")
      (if (call $path_open (i32.const 3) (i32.const 0) (i32.const 128) (i32.const 14)
            (i32.const 1) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const 16))
        (then unreachable))
      (drop (call $fd_close (i32.load (i32.const 16))))
      (i32.store (i32.const 16) (i32.const 64))
      (i32.store (i32.const 20) (i32.const 1))
      (drop (call $fd_read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 24)))
      (call $proc_exit (i32.const 0))))`,
)

const CLOEXEC_CHILD_REQ = JSON.stringify({
  executable: "/bin/wait-stdin",
  argv: ["/bin/wait-stdin"],
  env: {},
  cwd: "/",
  fds: [],
  exactDescriptors: true,
})
const CLOEXEC_CHILD_PROGRAM = await compileWat(
  "in-place-cloexec-child.wat",
  `(module
    (import "runtime_proc" "fd_cloexec" (func $fd_cloexec (param i32 i32) (result i32)))
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 64) "${encodeExecJson(JSON.parse(CLOEXEC_CHILD_REQ))}")
    (func (export "_start")
      (if (i32.ne (call $fd_cloexec (i32.const 1) (i32.const 1)) (i32.const 0)) (then unreachable))
      (drop (call $exec (i32.const 64) (i32.const ${CLOEXEC_CHILD_REQ.length})))
      unreachable))`,
)

const CLOEXEC_SPAWN_TEMPLATE = (stdinFd: number, writeFd: number) =>
  JSON.stringify({
    executable: "/bin/cloexec-child",
    argv: ["/bin/cloexec-child"],
    env: {},
    cwd: "/",
    job: 0,
    fds: [
      { parent: stdinFd, child: 0 },
      { parent: writeFd, child: 1 },
    ],
  })

// Parent creates pipe A [fd 4, fd 5] (cloexec pipe) and pipe B [fd 6, fd 7] (child stdin),
// spawns /bin/cloexec-child with child 0 <- 6 and child 3 <- 5, closes 5 and 6, reads 4 until
// immediate EOF while child's reused Worker stays alive in /bin/wait-stdin, writes "eof", closes 7,
// and waits for child exit.
const CLOEXEC_SPAWN_JSON = CLOEXEC_SPAWN_TEMPLATE(6, 5)
const CLOEXEC_PARENT_PROGRAM = await compileWat(
  "in-place-cloexec-parent.wat",
  `(module
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
    (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
    (import "runtime_proc" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 256) "${encodeExecJson(JSON.parse(CLOEXEC_SPAWN_JSON))}")
    (data (i32.const 512) "eof")
    (func (export "_start")
      (local $pid i32)
      (if (call $pipe (i32.const 16)) (then unreachable))
      (if (call $pipe (i32.const 24)) (then unreachable))
      ;; Expect pipe A = [4, 5] and pipe B = [6, 7] (preopen root is fd 3).
      (if (i32.ne (i32.load (i32.const 16)) (i32.const 4)) (then unreachable))
      (if (i32.ne (i32.load (i32.const 20)) (i32.const 5)) (then unreachable))
      (if (i32.ne (i32.load (i32.const 24)) (i32.const 6)) (then unreachable))
      (if (i32.ne (i32.load (i32.const 28)) (i32.const 7)) (then unreachable))
      (local.set $pid (call $spawn (i32.const 256) (i32.const ${CLOEXEC_SPAWN_JSON.length})))
      (if (i32.le_s (local.get $pid) (i32.const 0)) (then unreachable))
      (drop (call $fd_close (i32.const 5)))
      (drop (call $fd_close (i32.const 6)))
      ;; Block reading pipe A: EOF proves child's FD_CLOEXEC fd 3 closed immediately on execve
      ;; even though child's Worker #1 is still alive blocking on pipe B (fd 0).
      (i32.store (i32.const 40) (i32.const 64))
      (i32.store (i32.const 44) (i32.const 1))
      (if (call $fd_read (i32.const 4) (i32.const 40) (i32.const 1) (i32.const 48)) (then unreachable))
      (if (i32.ne (i32.load (i32.const 48)) (i32.const 0)) (then unreachable))
      (i32.store (i32.const 40) (i32.const 512))
      (i32.store (i32.const 44) (i32.const 3))
      (drop (call $fd_write (i32.const 1) (i32.const 40) (i32.const 1) (i32.const 48)))
      (drop (call $fd_close (i32.const 7)))
      (drop (call $fd_close (i32.const 4)))
      (if (i32.lt_s
            (call $waitid
              (i32.const ${WaitIdType.P_PID})
              (local.get $pid)
              (i32.const ${WaitIdOptions.WEXITED})
              (i32.const 80))
            (i32.const 0))
        (then unreachable))
      (call $proc_exit (i32.const 0))))`,
)

// Chains execve("/bin/chain") while decrementing the single-byte counter in /tmp/hops.
const CHAIN_EXEC_REQ = JSON.stringify({
  executable: "/bin/chain",
  argv: ["/bin/chain"],
  env: {},
  cwd: "/",
  fds: [],
  exactDescriptors: true,
})
const CHAIN_PROGRAM = await compileWat(
  "in-place-chain.wat",
  `(module
    (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 128) "tmp/hops")
    (data (i32.const 256) "${encodeExecJson(JSON.parse(CHAIN_EXEC_REQ))}")
    (data (i32.const 512) "chain-ok")
    (func (export "_start")
      (local $fd i32)
      (local $n i32)
      ;; Read counter byte from tmp/hops via preopen fd 3.
      (if (call $path_open (i32.const 3) (i32.const 0) (i32.const 128) (i32.const 8)
            (i32.const 0) (i64.const 66) (i64.const 0) (i32.const 0) (i32.const 16))
        (then unreachable))
      (local.set $fd (i32.load (i32.const 16)))
      (i32.store (i32.const 24) (i32.const 64))
      (i32.store (i32.const 28) (i32.const 1))
      (if (call $fd_read (local.get $fd) (i32.const 24) (i32.const 1) (i32.const 32)) (then unreachable))
      (drop (call $fd_close (local.get $fd)))
      (local.set $n (i32.load8_u (i32.const 64)))
      (if (i32.eqz (local.get $n))
        (then
          (i32.store (i32.const 24) (i32.const 512))
          (i32.store (i32.const 28) (i32.const 8))
          (drop (call $fd_write (i32.const 1) (i32.const 24) (i32.const 1) (i32.const 32)))
          (call $proc_exit (i32.const 0))))
      ;; Write n - 1 back with O_TRUNC (oflags = 8; rightsBase includes FD_READ | FD_WRITE | FD_FILESTAT_SET_SIZE).
      (i32.store8 (i32.const 64) (i32.sub (local.get $n) (i32.const 1)))
      (if (call $path_open (i32.const 3) (i32.const 0) (i32.const 128) (i32.const 8)
            (i32.const 8) (i64.const 4194370) (i64.const 0) (i32.const 0) (i32.const 16))
        (then unreachable))
      (local.set $fd (i32.load (i32.const 16)))
      (i32.store (i32.const 24) (i32.const 64))
      (i32.store (i32.const 28) (i32.const 1))
      (if (call $fd_write (local.get $fd) (i32.const 24) (i32.const 1) (i32.const 32)) (then unreachable))
      (drop (call $fd_close (local.get $fd)))
      (drop (call $exec (i32.const 256) (i32.const ${CHAIN_EXEC_REQ.length})))
      unreachable))`,
)

// Silent caller: creates tmp/ready (zero stdout/stderr bytes!), waits for 1 byte on stdin, calls
// execve("/bin/target"). If exec returns an error, writes (128 - errno) byte to stdout and loops.
const SILENT_RETRY_CALLER = await compileWat(
  "in-place-silent-retry.wat",
  `(module
    (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 128) "tmp/ready")
    (data (i32.const 256) "${encodeExecJson(JSON.parse(SIMPLE_EXEC_REQ))}")
    (func (export "_start")
      ;; Create tmp/ready without touching stdout/stderr (oflags = O_CREAT = 1).
      (if (call $path_open (i32.const 3) (i32.const 0) (i32.const 128) (i32.const 9)
            (i32.const 1) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const 16))
        (then unreachable))
      (drop (call $fd_close (i32.load (i32.const 16))))
      (loop $again
        (i32.store (i32.const 24) (i32.const 64))
        (i32.store (i32.const 28) (i32.const 1))
        (drop (call $fd_read (i32.const 0) (i32.const 24) (i32.const 1) (i32.const 32)))
        (if (i32.eqz (i32.load (i32.const 32))) (then (call $proc_exit (i32.const 0))))
        (i32.store8 (i32.const 64)
          (i32.sub (i32.const ${RETURNED_MARKER})
            (call $exec (i32.const 256) (i32.const ${SIMPLE_EXEC_REQ.length}))))
        (i32.store (i32.const 24) (i32.const 64))
        (i32.store (i32.const 28) (i32.const 1))
        (drop (call $fd_write (i32.const 1) (i32.const 24) (i32.const 1) (i32.const 32)))
        (br $again))))`,
)

// Target that creates tmp/target-ready, blocks for 1 byte on stdin, writes "reused-ok", exits 42.
const PAUSED_TARGET = await compileWat(
  "in-place-paused-target.wat",
  `(module
    (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 128) "tmp/target-ready")
    (data (i32.const 256) "reused-ok")
    (func (export "_start")
      (if (call $path_open (i32.const 3) (i32.const 0) (i32.const 128) (i32.const 16)
            (i32.const 1) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const 16))
        (then unreachable))
      (drop (call $fd_close (i32.load (i32.const 16))))
      (i32.store (i32.const 24) (i32.const 64))
      (i32.store (i32.const 28) (i32.const 1))
      (drop (call $fd_read (i32.const 0) (i32.const 24) (i32.const 1) (i32.const 32)))
      (i32.store (i32.const 24) (i32.const 256))
      (i32.store (i32.const 28) (i32.const 9))
      (drop (call $fd_write (i32.const 1) (i32.const 24) (i32.const 1) (i32.const 32)))
      (call $proc_exit (i32.const ${TARGET_EXIT}))))`,
)

// Tries an explicit bad fd first (bindsBeforeSeal -> -EBADF), writes returned errno byte, then
// executes valid /bin/target in place.
const BAD_FD_EXEC_REQ = JSON.stringify({
  executable: "/bin/target",
  argv: ["/bin/target"],
  env: {},
  cwd: "/",
  fds: [{ parent: 99, child: 3 }],
})
const BAD_FD_THEN_VALID_CALLER = await compileWat(
  "in-place-bad-fd-caller.wat",
  `(module
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 64) "${encodeExecJson(JSON.parse(BAD_FD_EXEC_REQ))}")
    (data (i32.const 512) "${encodeExecJson(JSON.parse(SIMPLE_EXEC_REQ))}")
    (func (export "_start")
      (i32.store8 (i32.const 32)
        (i32.sub (i32.const ${RETURNED_MARKER})
          (call $exec (i32.const 64) (i32.const ${BAD_FD_EXEC_REQ.length}))))
      (i32.store (i32.const 16) (i32.const 32))
      (i32.store (i32.const 20) (i32.const 1))
      (drop (call $fd_write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24)))
      (drop (call $exec (i32.const 512) (i32.const ${SIMPLE_EXEC_REQ.length})))
      unreachable))`,
)

function makeExecCallerFor(name: string, executable: string, shared = false) {
  const req = JSON.stringify({
    executable,
    argv: [executable],
    env: {},
    cwd: "/",
    fds: [],
    exactDescriptors: true,
  })
  if (shared) {
    return compileWat(
      name,
      `(module
        (import "wasi" "thread-spawn" (func (param i32) (result i32)))
        (import "env" "memory" (memory 1 2 shared))
        (export "memory" (memory 0))
        (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
        (data (i32.const 64) "${encodeExecJson(JSON.parse(req))}")
        (func (export "wasi_thread_start") (param i32 i32))
        (func (export "_start")
          (drop (call $exec (i32.const 64) (i32.const ${req.length})))
          unreachable))`,
    )
  }
  return compileWat(
    name,
    `(module
      (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
      (memory (export "memory") 1 1)
      (data (i32.const 64) "${encodeExecJson(JSON.parse(req))}")
      (func (export "_start")
        (drop (call $exec (i32.const 64) (i32.const ${req.length})))
        unreachable))`,
  )
}

const CALLER_NATIVE_REFUSAL = await makeExecCallerFor("in-place-call-refusal.wat", "/bin/refusal")
const CALLER_257 = await makeExecCallerFor("in-place-call-257.wat", "/bin/over-cap")
const CALLER_SHARED_TARGET = await makeExecCallerFor("in-place-call-shared.wat", "/bin/shared")
const SHARED_CALLER = await makeExecCallerFor("in-place-shared-caller.wat", "/bin/target", true)
const DEFINED_SHARED_CALLER = await compileWat(
  "in-place-defined-shared-caller.wat",
  `(module
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (memory (export "memory") 1 2 shared)
    (data (i32.const 64) "${encodeExecJson(JSON.parse(SIMPLE_EXEC_REQ))}")
    (func (export "_start")
      (drop (call $exec (i32.const 64) (i32.const ${SIMPLE_EXEC_REQ.length})))
      unreachable))`,
)
const OVER_CAP_CALLER = await compileWat(
  "in-place-257-caller.wat",
  `(module
    (import "runtime_proc" "exec" (func $exec (param i32 i32) (result i32)))
    (memory (export "memory") 257 257)
    (data (i32.const 64) "${encodeExecJson(JSON.parse(SIMPLE_EXEC_REQ))}")
    (func (export "_start")
      (drop (call $exec (i32.const 64) (i32.const ${SIMPLE_EXEC_REQ.length})))
      unreachable))`,
)
const NOTIFICATION_WORKER_URL = new URL("../browser/notification-worker.ts", import.meta.url).href

async function installBinaries(
  runtime: ReturnType<typeof createRuntimeWith>,
  programs: readonly { readonly path: string; readonly bytes: Uint8Array }[],
): Promise<void> {
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "in-place-reuse",
      programs: programs.map((entry) => ({ path: entry.path, source: async () => entry.bytes })),
    }),
  ])
}

async function fileExists(
  runtime: ReturnType<typeof createRuntimeWith>,
  path: string,
): Promise<boolean> {
  try {
    return Boolean(await runtime.filesystem.stat(path))
  } catch {
    return false
  }
}

async function waitForFile(
  runtime: ReturnType<typeof createRuntimeWith>,
  path: string,
): Promise<void> {
  let exists = false
  await until(() => {
    void fileExists(runtime, path).then((found) => {
      if (found) exists = true
    })
    return exists
  }, `file ${path}`)
}

const PAGE_LEDGER_KEY = Symbol.for("waffle.shared-memory.ledger")
const LEDGER_HOST = globalThis as typeof globalThis & {
  [PAGE_LEDGER_KEY]?: SharedMemoryLedger
}

/**
 * Runs `fn` against a fresh isolated `SharedMemoryLedger` whose finalizer is withheld so prior
 * tests' `awaiting-collection` buffers cannot be GC'd mid-assertion on 1-byte headroom checks.
 */
async function withIsolatedLedger<T>(
  platform: SharedMemoryPlatform,
  fn: (controls: { readonly fireAllReceipts: () => number }) => Promise<T>,
): Promise<T> {
  const previous = LEDGER_HOST[PAGE_LEDGER_KEY]
  const receiptIds = new Set<number>()
  let deliverReceipt: ((id: number) => void) | undefined
  LEDGER_HOST[PAGE_LEDGER_KEY] = new SharedMemoryLedger(platform, undefined, (receive) => {
    deliverReceipt = receive
    return {
      register(_target: object, id: number) {
        receiptIds.add(id)
      },
    }
  })
  const fireAllReceipts = (): number => {
    const ids = Array.from(receiptIds)
    receiptIds.clear()
    for (const id of ids) deliverReceipt?.(id)
    return ids.length
  }
  try {
    return await fn({ fireAllReceipts })
  } finally {
    if (previous === undefined) delete LEDGER_HOST[PAGE_LEDGER_KEY]
    else LEDGER_HOST[PAGE_LEDGER_KEY] = previous
  }
}

/**
 * Calibrates exact `execNeed` (live byte delta while Worker #1 stays alive running the in-place
 * successor) on a fresh isolated ledger with zero `awaiting-collection` interference.
 */
async function calibrateSilentInPlaceBytes(withHelper: boolean) {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(512 * 1024 * 1024),
    counts: BOUNDED_COUNTS,
  })
  return withIsolatedLedger(platform, async () => {
    const harness = new RuntimeQuotaHarness()
    const { clock } = manualClock()
    const restore = harness.install()
    const runtime = createRuntimeWith(
      { filesystem: { storage: "memory" }, sharedMemory: platform },
      { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
    )
    try {
      await runtime.filesystem.mkdirp("/tmp")
      await installBinaries(runtime, [
        { path: "/bin/caller", bytes: SILENT_RETRY_CALLER },
        { path: "/bin/target", bytes: PAUSED_TARGET },
        { path: "/bin/hold", bytes: HOLD_READY_PROGRAM },
      ])
      const helperIn = withHelper ? new TransformStream<Uint8Array, Uint8Array>() : undefined
      const helperWriter = helperIn?.writable.getWriter()
      const helper = helperIn
        ? runtime.spawn("/bin/hold", [], { stdin: helperIn.readable })
        : undefined
      if (helper) await waitForFile(runtime, "/tmp/hold-ready")
      const callerIn = new TransformStream<Uint8Array, Uint8Array>()
      const callerWriter = callerIn.writable.getWriter()
      const child = runtime.spawn("/bin/caller", [], {
        stdin: callerIn.readable,
        stdout: { onChunk: () => {} },
      })
      await waitForFile(runtime, "/tmp/ready")
      await flushMicrotasks()
      const before = runtime.sharedMemory.snapshot()
      expect(before.awaitingReleaseBytes).toBe(0)
      const reservedBefore = before.reservedBytes

      await callerWriter.write(new Uint8Array([1]))
      await waitForFile(runtime, "/tmp/target-ready")
      const after = runtime.sharedMemory.snapshot()
      expect(after.awaitingReleaseBytes).toBe(0)
      const execNeed = after.reservedBytes - reservedBefore
      expect(imagePreloadCount(harness)).toBe(0)

      await callerWriter.write(new Uint8Array([1]))
      await callerWriter.close()
      await helperWriter?.close()
      expect((await child.result).exit).toMatchObject({
        kind: ProcessExitKind.EXITED,
        code: TARGET_EXIT,
      })
      if (helper) await helper.result
      await runtime.dispose()
      return { reservedBefore, execNeed }
    } finally {
      harness.releaseAllHeldExits()
      await runtime.dispose().catch(() => {})
      restore()
    }
  })
}

test(
  "in-place execve commits with physical exit withheld, reuses Worker #1, and creates zero preloaded Worker #2",
  async () => {
    const harness = new RuntimeQuotaHarness()
    const { clock } = manualClock()
    const restore = harness.install()
    const runtime = createRuntimeWith(
      { filesystem: { storage: "memory" } },
      { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
    )
    try {
      await installBinaries(runtime, [
        { path: "/bin/caller", bytes: SIMPLE_EXEC_CALLER },
        { path: "/bin/target", bytes: TARGET_PROGRAM },
      ])
      harness.holdAllTerminated = true

      const result = await runtime.run("/bin/caller")
      expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: TARGET_EXIT })
      expect(TEXT_DECODER.decode(result.stdout.bytes)).toBe("reused-ok")
      expect(imagePreloadCount(harness)).toBe(0)

      const previewWorkers = harness.countedWorkers("waffle-preview1")
      const reused = previewWorkers.find((entry) => bootstrapPostCount(entry) >= 2)
      expect(reused).toBeDefined()
      expect(bootstrapPostCount(reused!)).toBe(2)

      // Both generations' charges stay live (zero debt) while physical exit is still withheld.
      expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
      const guestHoldersWhileHeld = runtime.sharedMemory
        .snapshot()
        .holders.filter((h) => h.label === "guest-memory" && h.declaredBytes > 0)
      expect(guestHoldersWhileHeld.length).toBeGreaterThanOrEqual(2)

      // Releasing physical exit settles both generations' tickets cleanly before dispose().
      harness.holdAllTerminated = false
      harness.releaseAllHeldExits()
      await until(
        () =>
          runtime.sharedMemory
            .snapshot()
            .holders.filter((h) => h.label === "guest-memory" && h.declaredBytes > 0).length === 0,
        "reused Worker charges to settle",
      )
      await runtime.dispose()
      expect(runtime.sharedMemory.snapshot().debtBytes).toBe(0)
    } finally {
      harness.holdAllTerminated = false
      harness.releaseAllHeldExits()
      await runtime.dispose().catch(() => {})
      restore()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "O_CLOEXEC pipe closes immediately on in-place execve while reused Worker #1 stays alive",
  async () => {
    const harness = new RuntimeQuotaHarness()
    const { clock } = manualClock()
    const restore = harness.install()
    const runtime = createRuntimeWith(
      { filesystem: { storage: "memory" } },
      { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
    )
    try {
      await installBinaries(runtime, [
        { path: "/bin/parent", bytes: CLOEXEC_PARENT_PROGRAM },
        { path: "/bin/cloexec-child", bytes: CLOEXEC_CHILD_PROGRAM },
        { path: "/bin/wait-stdin", bytes: WAIT_STDIN_PROGRAM },
      ])
      const result = await runtime.run("/bin/parent")
      expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
      expect(TEXT_DECODER.decode(result.stdout.bytes)).toBe("eof")
      expect(imagePreloadCount(harness)).toBe(0)
      const reusedChild = harness
        .countedWorkers("waffle-preview1")
        .find((entry) => bootstrapPostCount(entry) >= 2)
      expect(reusedChild).toBeDefined()
    } finally {
      harness.releaseAllHeldExits()
      await runtime.dispose().catch(() => {})
      restore()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "chained execve reuses Worker #1 until bounded mappedBytes cap (2 MiB) then rotates cleanly to a fresh Worker",
  async () => {
    const harness = new RuntimeQuotaHarness()
    const { clock } = manualClock()
    const restore = harness.install()
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(1024 * 1024 * 1024),
      counts: BOUNDED_COUNTS,
    })
    const runtime = createRuntimeWith(
      { filesystem: { storage: "memory" }, sharedMemory: platform },
      { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
    )
    try {
      await runtime.filesystem.mkdirp("/tmp")
      await runtime.filesystem.writeFile("/tmp/hops", new Uint8Array([8]))
      await installBinaries(runtime, [{ path: "/bin/chain", bytes: CHAIN_PROGRAM }])

      const result = await runtime.run("/bin/chain")
      expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
      expect(TEXT_DECODER.decode(result.stdout.bytes)).toBe("chain-ok")

      // Worker #1 reused across several consecutive generations, then rotated via PreloadedImage.
      const maxBootsOnOneWorker = Math.max(
        ...harness.countedWorkers("waffle-preview1").map((entry) => bootstrapPostCount(entry)),
      )
      expect(maxBootsOnOneWorker).toBeGreaterThanOrEqual(3)
      expect(imagePreloadCount(harness)).toBeGreaterThanOrEqual(1)
    } finally {
      harness.releaseAllHeldExits()
      await runtime.dispose().catch(() => {})
      restore()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "silent sole-writer execve succeeds at exact headroom total (0 new terminal order bytes) and returns recoverable ENOMEM 1 byte short of the 131,072-byte owner body",
  async () => {
    // Part 1: Calibrate exact bytes without helper (silent sole-writer exact fit).
    const exact = await calibrateSilentInPlaceBytes(false)
    expect(exact.execNeed).toBeGreaterThan(OWNER_BODY_MAX_BYTES)

    // Part 2: Silent sole-writer succeeds at EXACT headroom total (0 extra bytes for order word).
    const exactPlatform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(exact.reservedBefore + exact.execNeed + 2 * 1024 * 1024),
      counts: BOUNDED_COUNTS,
    })
    await withIsolatedLedger(exactPlatform, async () => {
      const harness = new RuntimeQuotaHarness()
      const { clock } = manualClock()
      const restore = harness.install()
      const runtime = createRuntimeWith(
        { filesystem: { storage: "memory" }, sharedMemory: exactPlatform },
        { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
      )
      let filler: SharedArrayBuffer | undefined
      try {
        await runtime.filesystem.mkdirp("/tmp")
        await installBinaries(runtime, [
          { path: "/bin/caller", bytes: SILENT_RETRY_CALLER },
          { path: "/bin/target", bytes: PAUSED_TARGET },
        ])
        const input = new TransformStream<Uint8Array, Uint8Array>()
        const writer = input.writable.getWriter()
        const out: Uint8Array[] = []
        const child = runtime.spawn("/bin/caller", [], {
          stdin: input.readable,
          stdout: { onChunk: (chunk) => void out.push(chunk) },
        })
        await waitForFile(runtime, "/tmp/ready")
        await flushMicrotasks()
        const snap = runtime.sharedMemory.snapshot()
        expect(snap.awaitingReleaseBytes).toBe(0)
        const avail = snap.availableBytes!
        expect(avail).toBeGreaterThanOrEqual(exact.execNeed)
        if (avail > exact.execNeed) filler = allocateSharedControl(avail - exact.execNeed)
        expect(runtime.sharedMemory.snapshot().availableBytes).toBe(exact.execNeed)
        await writer.write(new Uint8Array([1]))
        await waitForFile(runtime, "/tmp/target-ready")
        expect(imagePreloadCount(harness)).toBe(0)
        await writer.write(new Uint8Array([1]))
        await writer.close()
        const result = await child.result
        expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: TARGET_EXIT })
        expect(TEXT_DECODER.decode(Buffer.concat(out))).toBe("reused-ok")
        expect(filler === undefined || filler.byteLength > 0).toBe(true)
      } finally {
        filler = undefined
        harness.releaseAllHeldExits()
        await runtime.dispose().catch(() => {})
        restore()
      }
    })

    // Part 3: 1 byte short of exact headroom (specifically 1 byte short of 131,072-byte growable
    // owner body, the last shape in inPlaceAttachShapes) returns pre-seal -ENOMEM; caller stays
    // alive, writes stdout, and retries cleanly in place after helper exits.
    const withHelper = await calibrateSilentInPlaceBytes(true)
    const shortPlatform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(withHelper.reservedBefore + withHelper.execNeed + 2 * 1024 * 1024),
      counts: BOUNDED_COUNTS,
    })
    await withIsolatedLedger(shortPlatform, async () => {
      const harness = new RuntimeQuotaHarness()
      const { clock } = manualClock()
      const restore = harness.install()
      const runtime = createRuntimeWith(
        { filesystem: { storage: "memory" }, sharedMemory: shortPlatform },
        { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
      )
      let filler: SharedArrayBuffer | undefined
      try {
        await runtime.filesystem.mkdirp("/tmp")
        await installBinaries(runtime, [
          { path: "/bin/caller", bytes: SILENT_RETRY_CALLER },
          { path: "/bin/target", bytes: PAUSED_TARGET },
          { path: "/bin/hold", bytes: HOLD_READY_PROGRAM },
        ])
        const helperIn = new TransformStream<Uint8Array, Uint8Array>()
        const helperWriter = helperIn.writable.getWriter()
        const helper = runtime.spawn("/bin/hold", [], { stdin: helperIn.readable })
        await waitForFile(runtime, "/tmp/hold-ready")

        const callerIn = new TransformStream<Uint8Array, Uint8Array>()
        const callerWriter = callerIn.writable.getWriter()
        const outBytes: number[] = []
        const child = runtime.spawn("/bin/caller", [], {
          stdin: callerIn.readable,
          stdout: { onChunk: (chunk) => void outBytes.push(...chunk) },
        })
        await waitForFile(runtime, "/tmp/ready")
        await flushMicrotasks()
        const snap = runtime.sharedMemory.snapshot()
        expect(snap.awaitingReleaseBytes).toBe(0)
        const avail = snap.availableBytes!
        const targetShort = withHelper.execNeed - 1
        expect(avail).toBeGreaterThanOrEqual(targetShort)
        if (avail > targetShort) filler = allocateSharedControl(avail - targetShort)
        expect(runtime.sharedMemory.snapshot().availableBytes).toBe(targetShort)

        // Attempt 1: 1 byte short -> recoverable pre-seal -ENOMEM; caller stays alive and writes.
        await callerWriter.write(new Uint8Array([1]))
        await until(() => outBytes.length >= 1, "caller ENOMEM byte")
        expect(outBytes[0]! - RETURNED_MARKER).toBe(ENOMEM)
        expect(imagePreloadCount(harness)).toBe(0)

        // End helper to free memory, then retry exec in place on the same live Worker #1.
        await helperWriter.close()
        await helper.result
        await callerWriter.write(new Uint8Array([1]))
        await waitForFile(runtime, "/tmp/target-ready")
        expect(imagePreloadCount(harness)).toBe(0)
        await callerWriter.write(new Uint8Array([1]))
        await callerWriter.close()

        const result = await child.result
        expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: TARGET_EXIT })
        expect(TEXT_DECODER.decode(new Uint8Array(outBytes.slice(1)))).toBe("reused-ok")
        expect(filler === undefined || filler.byteLength > 0).toBe(true)
      } finally {
        filler = undefined
        harness.releaseAllHeldExits()
        await runtime.dispose().catch(() => {})
        restore()
      }
    })
  },
  SUBPROCESS_TEST_MS,
)

test(
  "post-seal native instantiation refusal ends launched image with exit 126 + diagnostic (silent predecessor), and bindsBeforeSeal fails pre-seal",
  async () => {
    const harness = new RuntimeQuotaHarness()
    const { clock } = manualClock()
    const restore = harness.install()
    const hostDiagnostics: unknown[] = []
    const runtime = createRuntimeWith(
      { filesystem: { storage: "memory" } },
      {
        mainSpareClock: clock,
        mainSpareLocks: () => harness.locks as unknown as LockManager,
        onError: (error) => {
          hostDiagnostics.push(error)
        },
      },
    )
    try {
      await installBinaries(runtime, [
        { path: "/bin/call-refusal", bytes: CALLER_NATIVE_REFUSAL },
        { path: "/bin/refusal", bytes: NATIVE_REFUSAL_TARGET },
        { path: "/bin/bad-fd", bytes: BAD_FD_THEN_VALID_CALLER },
        { path: "/bin/target", bytes: TARGET_PROGRAM },
      ])

      // 1. Silent predecessor -> in-place exec -> post-seal native instantiation refusal -> exit 126 + diagnostic.
      const refused = await runtime.run("/bin/call-refusal")
      expect(refused.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 126 })
      expect(hostDiagnostics.map(String).join("\n")).toContain("couldn't create Table")
      expect(imagePreloadCount(harness)).toBe(0)
      expect(
        harness.countedWorkers("waffle-preview1").some((entry) => bootstrapPostCount(entry) >= 2),
      ).toBe(true)

      // 2. Generation-2 native RangeError allocation refusal in worker/completion.ts -> exit 126 + diagnostic.
      const nativeRangeError = new RangeError("WebAssembly.Memory(): could not allocate memory")
      expect(isFailedAllocation(nativeRangeError)).toBe(true)
      const finish = workerFinishResult({ error: nativeRangeError }, false, 2)
      expect(finish.ownCode).toBe(126)
      expect(finish.replacementFailure).toBe(true)
      expect(finish.ownResult).toMatchObject({ kind: ProcessExitKind.EXITED, code: 126 })
      const errorMsg = workerCompletionMessage(
        { error: nativeRangeError },
        { kind: ProcessExitKind.EXITED, code: 126, status: 126 },
        {
          legacy: false,
          settled: false,
          runtime: true,
          startupFailure: finish.startupFailure,
          replacementFailure: finish.replacementFailure,
          startupDiagnostic: finish.startupDiagnostic,
          sleep: "atomics",
          cleanupErrors: [],
        },
      )
      expect(errorMsg.type).toBe(WorkerMessageType.ERROR)
      if (errorMsg.type === WorkerMessageType.ERROR) {
        expect(errorMsg.code).toBe(126)
        expect(errorMsg.diagnostic).toContain("could not allocate memory")
      }

      // 3. bindsBeforeSeal explicit bad descriptor fails pre-seal (-EBADF) while caller stays alive
      // and then succeeds on a valid in-place execve.
      const badFdRun = await runtime.run("/bin/bad-fd")
      expect(badFdRun.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: TARGET_EXIT })
      expect(badFdRun.stdout.bytes[0]! - RETURNED_MARKER).toBe(EBADF)
      expect(TEXT_DECODER.decode(badFdRun.stdout.bytes.slice(1))).toBe("reused-ok")
      expect(imagePreloadCount(harness)).toBe(0)
    } finally {
      harness.releaseAllHeldExits()
      await runtime.dispose().catch(() => {})
      restore()
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "ineligible targets (initialPages > 256, zero memories, shared target) and callers (custom preview1, imported/defined shared caller, 257-page private caller) fall back to PreloadedImage",
  async () => {
    // 1. Built-in runtime fallback cases: 257 target, 0 memories, shared target, imported shared
    //    caller, defined shared caller, and 257-page private caller.
    {
      const harness = new RuntimeQuotaHarness()
      const { clock } = manualClock()
      const restore = harness.install()
      const runtime = createRuntimeWith(
        { filesystem: { storage: "memory" } },
        { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
      )
      try {
        await installBinaries(runtime, [
          { path: "/bin/over-cap", bytes: OVER_CAP_TARGET },
          { path: "/bin/shared", bytes: SHARED_TARGET },
          { path: "/bin/target", bytes: TARGET_PROGRAM },
          { path: "/bin/call-257", bytes: CALLER_257 },
          { path: "/bin/call-shared", bytes: CALLER_SHARED_TARGET },
          { path: "/bin/shared-caller", bytes: SHARED_CALLER },
          { path: "/bin/defined-shared-caller", bytes: DEFINED_SHARED_CALLER },
          { path: "/bin/over-cap-caller", bytes: OVER_CAP_CALLER },
        ])

        const before257 = imagePreloadCount(harness)
        const r257 = await runtime.run("/bin/call-257")
        expect(r257.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: TARGET_EXIT })
        expect(imagePreloadCount(harness)).toBe(before257 + 1)

        // Undeclared / zero-memory module is rejected by target eligibility gate.
        const zeroModule = new WebAssembly.Module(ZERO_MEM_TARGET)
        expect(
          isInPlaceTargetEligible({
            kind: "module",
            module: zeroModule,
            adapter: "waffle-preview1",
            execution: {
              kind: ExecutionKind.GUEST,
              preview1: true,
              launch: () => ({ terminate() {} }),
            },
            interruptible: false,
          }),
        ).toBe(false)

        const workersBeforeSharedTarget = harness.countedWorkers("waffle-preview1").length
        const rSharedTarget = await runtime.run("/bin/call-shared")
        expect(rSharedTarget.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
        expect(harness.countedWorkers("waffle-preview1").length).toBeGreaterThan(
          workersBeforeSharedTarget,
        )

        const beforeImportedSharedCaller = imagePreloadCount(harness)
        const rImportedSharedCaller = await runtime.run("/bin/shared-caller")
        expect(rImportedSharedCaller.exit).toMatchObject({
          kind: ProcessExitKind.EXITED,
          code: TARGET_EXIT,
        })
        expect(imagePreloadCount(harness)).toBe(beforeImportedSharedCaller + 1)

        const beforeDefinedSharedCaller = imagePreloadCount(harness)
        const rDefinedSharedCaller = await runtime.run("/bin/defined-shared-caller")
        expect(rDefinedSharedCaller.exit).toMatchObject({
          kind: ProcessExitKind.EXITED,
          code: TARGET_EXIT,
        })
        expect(imagePreloadCount(harness)).toBe(beforeDefinedSharedCaller + 1)

        const beforeOverCapCaller = imagePreloadCount(harness)
        const rOverCapCaller = await runtime.run("/bin/over-cap-caller")
        expect(rOverCapCaller.exit).toMatchObject({
          kind: ProcessExitKind.EXITED,
          code: TARGET_EXIT,
        })
        expect(imagePreloadCount(harness)).toBe(beforeOverCapCaller + 1)

        // None of the ineligible runs above may have reused any preview1 Worker across execve.
        expect(
          harness
            .countedWorkers("waffle-preview1")
            .every((entry) => bootstrapPostCount(entry) <= 1),
        ).toBe(true)
      } finally {
        harness.releaseAllHeldExits()
        await runtime.dispose().catch(() => {})
        restore()
      }
    }

    // 2. Custom workers.preview1 factory is excluded from in-place reuse.
    {
      const customWorkerUrl = new URL("../browser/preview1-worker.ts", import.meta.url).href
      let constructed = 0
      const runtime = createRuntime({
        filesystem: { storage: "memory" },
        workers: {
          preview1: () => {
            constructed++
            return new Worker(customWorkerUrl)
          },
        },
      })
      try {
        await installBinaries(runtime, [
          { path: "/bin/caller", bytes: SIMPLE_EXEC_CALLER },
          { path: "/bin/target", bytes: TARGET_PROGRAM },
        ])
        const result = await runtime.run("/bin/caller")
        expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: TARGET_EXIT })
        // Caller Worker #1 + fresh preloaded Worker #2.
        expect(constructed).toBe(2)
      } finally {
        await runtime.dispose().catch(() => {})
      }
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "late runtime.processes() and runtime.display() exposure disable in-place execve admission",
  async () => {
    // 1. Late runtime.processes() disables in-place reuse after an earlier reuse succeeded.
    {
      const harness = new RuntimeQuotaHarness()
      const { clock } = manualClock()
      const restore = harness.install()
      const runtime = createRuntimeWith(
        { filesystem: { storage: "memory" } },
        { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
      )
      try {
        await installBinaries(runtime, [
          { path: "/bin/caller", bytes: SIMPLE_EXEC_CALLER },
          { path: "/bin/target", bytes: TARGET_PROGRAM },
        ])

        const first = await runtime.run("/bin/caller")
        expect(first.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: TARGET_EXIT })
        expect(imagePreloadCount(harness)).toBe(0)
        expect(
          harness
            .countedWorkers("waffle-preview1")
            .some((entry) => bootstrapPostCount(entry) === 2),
        ).toBe(true)

        await runtime.processes()
        const workersBeforeSecond = harness.countedWorkers("waffle-preview1").length
        const second = await runtime.run("/bin/caller")
        expect(second.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: TARGET_EXIT })
        expect(imagePreloadCount(harness)).toBe(1)
        const secondWorkers = harness.countedWorkers("waffle-preview1").slice(workersBeforeSecond)
        expect(secondWorkers.every((entry) => bootstrapPostCount(entry) <= 1)).toBe(true)
      } finally {
        harness.releaseAllHeldExits()
        await runtime.dispose().catch(() => {})
        restore()
      }
    }

    // 2. runtime.display() disables in-place reuse via canSpeculateMain().
    {
      const harness = new RuntimeQuotaHarness()
      const { clock } = manualClock()
      const restore = harness.install()
      const runtime = createRuntimeWith(
        { filesystem: { storage: "memory" } },
        { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
      )
      try {
        await installBinaries(runtime, [
          { path: "/bin/caller", bytes: SIMPLE_EXEC_CALLER },
          { path: "/bin/target", bytes: TARGET_PROGRAM },
        ])
        await runtime.display()
        const result = await runtime.run("/bin/caller")
        expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: TARGET_EXIT })
        expect(imagePreloadCount(harness)).toBe(1)
        expect(
          harness
            .countedWorkers("waffle-preview1")
            .every((entry) => bootstrapPostCount(entry) <= 1),
        ).toBe(true)
      } finally {
        harness.releaseAllHeldExits()
        await runtime.dispose().catch(() => {})
        restore()
      }
    }
  },
  SUBPROCESS_TEST_MS,
)

test(
  "repeated in-place execs retire predecessor ownLaunch handles while runtime stays live without terminating successors",
  async () => {
    const harness = new RuntimeQuotaHarness()
    const { clock } = manualClock()
    const restore = harness.install()
    const terminatedGenerations: number[] = []
    const runtime = createRuntimeWith(
      { filesystem: { storage: "memory" } },
      {
        mainSpareClock: clock,
        mainSpareLocks: () => harness.locks as unknown as LockManager,
        onLaunchHandle: (context, handle) => ({
          terminate() {
            terminatedGenerations.push(context.generation)
            return handle.terminate()
          },
        }),
      },
    )
    try {
      await installBinaries(runtime, [
        { path: "/bin/caller", bytes: SIMPLE_EXEC_CALLER },
        { path: "/bin/target", bytes: TARGET_PROGRAM },
      ])

      for (let runIndex = 0; runIndex < 3; runIndex++) {
        const result = await runtime.run("/bin/caller")
        expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: TARGET_EXIT })
        expect(TEXT_DECODER.decode(result.stdout.bytes)).toBe("reused-ok")
      }
      expect(imagePreloadCount(harness)).toBe(0)
      const reusedWorkers = harness
        .countedWorkers("waffle-preview1")
        .filter((entry) => bootstrapPostCount(entry) === 2)
      expect(reusedWorkers).toHaveLength(3)

      // All three gen-1 predecessor handles settled right at transfer while the runtime stays live.
      expect(terminatedGenerations).toEqual([1, 2, 1, 2, 1, 2])

      // Runtime disposal observes zero leftover gen-1 handles in physicalStops.
      await runtime.dispose()
      expect(terminatedGenerations).toEqual([1, 2, 1, 2, 1, 2])
    } finally {
      harness.releaseAllHeldExits()
      await runtime.dispose().catch(() => {})
      restore()
    }
  },
  SUBPROCESS_TEST_MS,
)

function releaseTerminatedPreview1(harness: RuntimeQuotaHarness): void {
  for (const guest of harness.countedWorkers("waffle-preview1")) {
    if (guest.terminated && !guest.exited) guest.completePhysicalExit()
  }
}

function countTwelveByteControls(rt: ReturnType<typeof createRuntimeWith>): number {
  return rt.sharedMemory
    .snapshot()
    .holders.filter((h) => h.label === "control" && h.declaredBytes === NOTIFICATION_STATE_BYTES)
    .length
}

function allNotifyWorkersExited(harness: RuntimeQuotaHarness): boolean {
  return harness.countedWorkers("waffle-notify").every((entry) => entry.terminated && entry.exited)
}

function liveGuestMemoryCount(rt: ReturnType<typeof createRuntimeWith>): number {
  return rt.sharedMemory
    .snapshot()
    .holders.filter((h) => h.label === "guest-memory" && h.declaredBytes > 0).length
}

function controlDebtCount(rt: ReturnType<typeof createRuntimeWith>): number {
  return rt.sharedMemory
    .snapshot()
    .holders.filter((h) => h.label === "control" && h.state === ChargeState.Debt).length
}

test(
  "SharedRelay retains 12-byte notification state charges past drop and terminate() return until actual physical exit, and custom workers.notification stays exposed",
  async () => {
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(512 * 1024 * 1024),
      counts: BOUNDED_COUNTS,
    })

    // 1. Built-in SharedRelay under RuntimeQuotaHarness.holdAllTerminated:
    //    drop (non-last), terminate() return (last, exited === false), and physical exit are independent.
    await withIsolatedLedger(platform, async () => {
      const harness = new RuntimeQuotaHarness()
      const { clock } = manualClock()
      const restore = harness.install()
      const runtime = createRuntimeWith(
        { filesystem: { storage: "memory" }, sharedMemory: platform },
        { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
      )
      try {
        await runtime.filesystem.mkdirp("/tmp")
        await installBinaries(runtime, [
          { path: "/bin/hold", bytes: HOLD_READY_PROGRAM },
          { path: "/bin/caller", bytes: SIMPLE_EXEC_CALLER },
          { path: "/bin/target", bytes: TARGET_PROGRAM },
        ])

        const helperIn = new TransformStream<Uint8Array, Uint8Array>()
        const helperWriter = helperIn.writable.getWriter()
        const helper = runtime.spawn("/bin/hold", [], { stdin: helperIn.readable })
        await waitForFile(runtime, "/tmp/hold-ready")

        const baselineBeforeExec = countTwelveByteControls(runtime)
        const notifyBefore = harness.countedWorkers("waffle-notify")
        expect(notifyBefore).toHaveLength(1)
        const relayWorker = notifyBefore[0]!

        harness.holdAllTerminated = true

        // Run caller -> target (2 more bridges on the SAME live relay Worker).
        const execResult = await runtime.run("/bin/caller")
        expect(execResult.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: TARGET_EXIT })
        expect(imagePreloadCount(harness)).toBe(0)

        // Release ONLY the exec guest preview1 Worker exit; relay is still alive (non-last drops).
        releaseTerminatedPreview1(harness)
        await Bun.sleep(20)
        expect(relayWorker.terminated).toBe(false)
        expect(relayWorker.exited).toBe(false)
        expect(countTwelveByteControls(runtime)).toBe(baselineBeforeExec + 2)

        // End helper (last bridge) -> relay.terminate() returns, but exited stays false!
        await helperWriter.close()
        expect((await helper.result).exit).toMatchObject({
          kind: ProcessExitKind.EXITED,
          code: 0,
        })
        // Release ONLY guest preview1 exits (NOT waffle-notify).
        releaseTerminatedPreview1(harness)
        await until(() => relayWorker.terminated, "relay terminate() call")
        await Bun.sleep(20)
        expect(relayWorker.exited).toBe(false)
        // ALL 3 notification state charges MUST remain reserved while relay exited === false!
        expect(countTwelveByteControls(runtime)).toBe(baselineBeforeExec + 2)

        // Now prove physical exit of the notification Worker: all 3 state charges release cleanly.
        harness.holdAllTerminated = false
        relayWorker.completePhysicalExit()
        await until(
          () => countTwelveByteControls(runtime) === baselineBeforeExec - 1,
          "notification state charges to release after relay physical exit",
        )
        // Zero control/notification debt (bounded guest-control quota consumed by execve is separate).
        expect(controlDebtCount(runtime)).toBe(0)
        await runtime.dispose()
      } finally {
        harness.holdAllTerminated = false
        harness.releaseAllHeldExits()
        await runtime.dispose().catch(() => {})
        restore()
      }
    })

    // 2. Custom workers.notification with processesPrivate() === true classifies state as exposed:
    //    undeferred after both physical exits, settled only by finalization receipt (not directly, not debt).
    await withIsolatedLedger(platform, async ({ fireAllReceipts }) => {
      const harness = new RuntimeQuotaHarness()
      const { clock } = manualClock()
      const restore = harness.install()
      let customNotifyCount = 0
      const runtime = createRuntimeWith(
        {
          filesystem: { storage: "memory" },
          workers: {
            notification: () => {
              customNotifyCount++
              return new Worker(NOTIFICATION_WORKER_URL, {
                type: "module",
                name: "waffle-notify",
              })
            },
          },
          sharedMemory: platform,
        },
        { mainSpareClock: clock, mainSpareLocks: () => harness.locks as unknown as LockManager },
      )
      try {
        await installBinaries(runtime, [
          { path: "/bin/caller", bytes: SIMPLE_EXEC_CALLER },
          { path: "/bin/target", bytes: TARGET_PROGRAM },
        ])
        const beforeCount = countTwelveByteControls(runtime)
        const result = await runtime.run("/bin/caller")
        expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: TARGET_EXIT })
        expect(customNotifyCount).toBeGreaterThanOrEqual(1)
        // Wait for both guest and custom notification Worker to physically exit.
        await until(
          () => allNotifyWorkersExited(harness),
          "custom notification worker physical exit",
        )
        await until(() => liveGuestMemoryCount(runtime) === 0, "guest physical exit settlement")
        await Bun.sleep(20)
        // Exposed charges stay reserved after both proofs (zero control debt, awaiting receipt).
        expect(controlDebtCount(runtime)).toBe(0)
        expect(countTwelveByteControls(runtime)).toBe(beforeCount + 2)

        // Delivering finalization receipts now settles the undeferred exposed charges.
        expect(fireAllReceipts()).toBeGreaterThan(0)
        expect(countTwelveByteControls(runtime)).toBe(beforeCount)
        expect(controlDebtCount(runtime)).toBe(0)
        await runtime.dispose()
      } finally {
        harness.releaseAllHeldExits()
        await runtime.dispose().catch(() => {})
        restore()
      }
    })
  },
  SUBPROCESS_TEST_MS,
)
