import { EINTR } from "../../core/control/errno.js"
import { DispatchFlags, RuntimeSignalMode } from "../../core/control/signal-restart.js"
import { Signal } from "../../proc/types.js"
import { compileWat } from "./preview1-runtime.js"

const ROOT_FD = 3
const encoder = new TextEncoder()

function watBytes(text: string): string {
  return Array.from(encoder.encode(text), (byte) => "\\" + byte.toString(16).padStart(2, "0")).join(
    "",
  )
}

/**
 * Preview1 guest that installs a real `SIGINT` handler (no `SA_RESTART`), calls `path_filestat_get`
 * on `relativePath`, verifies the handler ran and the call returned `EINTR`, prints `H` then `E\n`,
 * and exits 0.
 */
export function compileLazySigintGuest(relativePath: string): Promise<Uint8Array<ArrayBuffer>> {
  const wat = `
    (module
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "path_filestat_get" (func $stat (param i32 i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
      (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
      (import "runtime_proc" "claim_signal" (func $claim_signal (param i32) (result i32)))
      (memory (export "memory") 1)
      (data (i32.const 120) "H")
      (data (i32.const 130) "E\\0a")
      (data (i32.const 200) "${watBytes(relativePath)}")
      (func $emit (param $offset i32) (param $length i32)
        (i32.store (i32.const 56) (local.get $offset))
        (i32.store (i32.const 60) (local.get $length))
        (drop (call $fd_write (i32.const 1) (i32.const 56) (i32.const 1) (i32.const 64))))
      (func (export "__waffle_signal_dispatch") (result i32)
        (if (i32.ne (call $claim_signal (i32.const 64)) (i32.const ${Signal.SIGINT}))
          (then (return (i32.const ${DispatchFlags.NONE}))))
        (i32.store (i32.const 0) (i32.add (i32.load (i32.const 0)) (i32.const 1)))
        (call $emit (i32.const 120) (i32.const 1))
        (i32.const ${DispatchFlags.RAN}))
      (func (export "_start")
        (local $rc i32)
        (local $ran i32)
        (drop (call $signal (i32.const ${Signal.SIGINT}) (i32.const ${RuntimeSignalMode.HANDLE})))
        (local.set $rc (call $stat (i32.const ${ROOT_FD}) (i32.const 1) (i32.const 200) (i32.const ${relativePath.length}) (i32.const 320)))
        (local.set $ran (i32.load (i32.const 0)))
        (if (i32.ne (local.get $rc) (i32.const ${EINTR})) (then (call $proc_exit (i32.const 4))))
        (if (i32.eqz (local.get $ran)) (then (call $proc_exit (i32.const 5))))
        (call $emit (i32.const 130) (i32.const 2))
        (call $proc_exit (i32.const 0)))
    )`
  return compileWat("lazy-sigint-guest.wat", wat)
}
