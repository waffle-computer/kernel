import { writeSync } from "node:fs"
import { compileWat, createPreview1Runtime } from "./preview1-runtime.js"

/**
 * Runs one command with byte stdin and prints what came of it, as JSON. A livelock of the host
 * loop stops this process's timers too, so the test runs it as a child it can kill.
 * Arguments: the bytes of stdin, and the deadline in milliseconds if the guest should never read
 * past the first ten bytes.
 */
export interface StdinBackpressureResult {
  readonly exit: unknown
  readonly stopRequested: unknown
  readonly stdout: number
}

/** More than a pipe holds, so the guest waits for the host to take it before it reads on. */
const OUTPUT_BLOCKS = 256
const BLOCK = 4096

/**
 * Reads ten bytes, writes 1 MiB, then reads stdin to its end and exits with the bytes read modulo
 * 251. With an argument it sleeps instead of reading on.
 */
const GUEST = `(module
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $args (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (func $fail (param $errno i32)
    (if (local.get $errno) (then (call $exit (i32.const 255)))))
  (func $move (param $fd i32) (param $bytes i32) (result i32)
    (i32.store (i32.const 0) (i32.const 1024))
    (i32.store (i32.const 4) (local.get $bytes))
    (if (local.get $fd)
      (then (call $fail (call $write (local.get $fd) (i32.const 0) (i32.const 1) (i32.const 8))))
      (else (call $fail (call $read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8)))))
    (i32.load (i32.const 8)))
  (func (export "_start") (local $total i32) (local $left i32) (local $count i32)
    (local.set $total (call $move (i32.const 0) (i32.const 10)))
    (local.set $left (i32.const ${OUTPUT_BLOCKS * BLOCK}))
    (loop $output
      (local.set $left (i32.sub (local.get $left) (call $move (i32.const 1) (i32.const ${BLOCK}))))
      (br_if $output (i32.gt_s (local.get $left) (i32.const 0))))
    (call $fail (call $args (i32.const 16) (i32.const 20)))
    (if (i32.gt_u (i32.load (i32.const 16)) (i32.const 1))
      (then
        (i32.store (i32.const 80) (i32.const 1))
        (i64.store (i32.const 88) (i64.const 60000000000))
        (loop $sleep
          (call $fail (call $poll (i32.const 64) (i32.const 128) (i32.const 1) (i32.const 24)))
          (br $sleep))))
    (loop $input
      (local.set $count (call $move (i32.const 0) (i32.const ${BLOCK})))
      (local.set $total (i32.add (local.get $total) (local.get $count)))
      (br_if $input (local.get $count)))
    (call $exit (i32.rem_u (local.get $total) (i32.const 251)))))`

async function run(size: number, deadlineMs: number | undefined): Promise<StdinBackpressureResult> {
  const runtime = createPreview1Runtime()
  try {
    const path = "/bin/stdin"
    const source = await compileWat("stdin-backpressure.wat", GUEST)
    runtime.registerProgram(path, { adapter: "preview1", source })
    await runtime.filesystem.writeFile(path, source, { mode: 0o755 })
    const result = await runtime.run(path, deadlineMs ? ["stall"] : [], {
      stdin: new Uint8Array(size),
      stdout: { limitBytes: 2 * OUTPUT_BLOCKS * BLOCK },
      deadlineMs,
    })
    const { exit, stopRequested, stdout } = result
    return { exit, stopRequested, stdout: stdout.bytes.length }
  } finally {
    await runtime.dispose()
  }
}

const [size, deadline] = process.argv.slice(2).map(Number)
writeSync(1, JSON.stringify(await run(size!, deadline)))
process.exit(0)
