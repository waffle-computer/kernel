import { InterruptProfile } from "../../core/interrupt-profile.js"
import { ContinuationAbi as abi } from "../../interrupt/continuation-abi.js"
import { loadWafflify } from "../../interrupt/wafflify-prepare.js"
import { compileWat } from "./preview1-runtime.js"

/** What the second child exits with. */
export const CHILD_CODE = 5

/**
 * Links audio without a session for it and forks twice. The first fork must fail and the second
 * must work. Prints the first fork's errno, then the second child's exit code.
 */
export async function deviceForkGuest() {
  const { host_module: proc, intrinsic_module: intrinsic, ...fork } = abi.imports
  // Reading a reference global keeps the rewind copies in the program, without a companion.
  const eager = "(drop (global.get $ref))"
  const bytes = await compileWat(
    "device-fork.wat",
    `(module
    (import "${intrinsic}" "${fork.suspend}" (func $suspend (param i32 i32) (result i32)))
    (import "${proc}" "${fork.fork_reserve}" (func $reserve (result i32)))
    (import "${proc}" "${fork.fork_resume}" (func $resume (result i32)))
    (import "${proc}" "signal" (func $signal (param i32 i32) (result i32)))
    (import "${proc}" "waitid" (func $waitid (param i32 i32 i32 i32) (result i32)))
    (import "runtime_audio" "open" (func (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 4 16)
    (global $ref funcref (ref.null func))
    (func $fork (result i32) (local $rc i32)
      ${eager}
      (local.set $rc (call $reserve))
      (if (local.get $rc) (then (return (local.get $rc))))
      (drop (call $signal (i32.const 0) (i32.const 6)))
      (drop (call $suspend (i32.const 65536) (i32.const ${abi.static_arena.bytes})))
      (local.set $rc (call $resume))
      (drop (call $signal (i32.const 0) (i32.const 7)))
      (local.get $rc))
    (func (export "_start") (local $pid i32)
      ${eager}
      (local.set $pid (call $fork))
      (if (i32.ge_s (local.get $pid) (i32.const 0)) (then (call $exit (i32.const 90))))
      (i32.store8 (i32.const 128) (i32.sub (i32.const 0) (local.get $pid)))
      (local.set $pid (call $fork))
      (if (i32.lt_s (local.get $pid) (i32.const 0)) (then (call $exit (i32.const 91))))
      (if (i32.eqz (local.get $pid)) (then (call $exit (i32.const ${CHILD_CODE}))))
      ;; waitid(P_PID, pid, WEXITED, info): the status is 8 bytes into info.
      (if (call $waitid (i32.const 1) (local.get $pid) (i32.const 4) (i32.const 4096))
        (then (call $exit (i32.const 92))))
      (i32.store8 (i32.const 129) (i32.load (i32.const 4104)))
      (i32.store (i32.const 136) (i32.const 128))
      (i32.store (i32.const 140) (i32.const 2))
      (if (call $write (i32.const 1) (i32.const 136) (i32.const 1) (i32.const 144))
        (then (call $exit (i32.const 93))))
      (call $exit (i32.const 0))))`,
  )
  const prepare = await loadWafflify()
  return prepare(bytes, InterruptProfile.Ordinary)
}
