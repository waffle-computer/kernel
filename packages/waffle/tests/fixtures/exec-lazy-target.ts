import { InterruptProfile } from "../../core/interrupt-profile.js"
import { ContinuationAbi } from "../../interrupt/continuation-abi.js"
import { loadWafflify } from "../../interrupt/wafflify-prepare.js"
import { compileWat } from "./preview1-runtime.js"

export const TARGET_EXIT = 42

// Target that creates tmp/target-ready, blocks for 1 byte on stdin, writes "reused-ok", exits 42.
const source = await compileWat(
  "in-place-paused-target.wat",
  `(module
    (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
    (import "runtime_proc" "fork_reserve" (func $reserve (result i32)))
    (import "runtime_proc" "fork_resume" (func $resume (result i32)))
    (memory (export "memory") 2 2)
    (func $fork
      (if (call $reserve) (then return))
      (drop (call $suspend (i32.const 65536) (i32.const ${ContinuationAbi.static_arena.bytes})))
      (drop (call $resume)))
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
      ;; Keep a lazy fork path in the image. The exec tests send 1 and never take it.
      (if (i32.eqz (i32.load8_u (i32.const 64))) (then (call $fork)))
      (i32.store (i32.const 24) (i32.const 256))
      (i32.store (i32.const 28) (i32.const 9))
      (drop (call $fd_write (i32.const 1) (i32.const 24) (i32.const 1) (i32.const 32)))
      (call $proc_exit (i32.const ${TARGET_EXIT}))))`,
)

const prepare = await loadWafflify()
const { bytes, receipt } = prepare(source, InterruptProfile.Ordinary)
export const lazyExecTarget = { path: "/bin/target", bytes, prepared: receipt }
