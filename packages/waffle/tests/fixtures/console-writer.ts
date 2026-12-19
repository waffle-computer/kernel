import { RebootCommand } from "../../core/control/boot-types.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../../core/rights.js"
import { O_CREAT } from "../../core/wasi/preview1-flags.js"

// A program that writes known text to its console or to another terminal, then ends in a chosen
// way. Both the Bun and the browser tests of a system's last console output run it.

export const DONE_FILE = "written"
/** A whole output queue: a write of it returns although nobody reads. */
export const QUEUE = 65_536
const ROOT_FD = 3
const CONSOLE_FD = 1
const PATHS = 16
const DONE_AT = 32
const IOVEC = 64
const COUNT = 72
const OPENED = 76
const TEXT = 1024
const FIRST_CHAR = 33
const CHARS = 94

/** Position `index` of the output, as the guest writes it: printable, so the terminal keeps it. */
const charAt = (index: number) => FIRST_CHAR + ((index * 7) % CHARS)
export const expected = (size: number) =>
  Uint8Array.from({ length: size }, (_, index) => charAt(index))

/** How PID 1 goes on after its writes. */
export const Ending = {
  EXIT: "(return)",
  TRAP: "(unreachable)",
  POWER_OFF: `(drop (call $reboot (i32.const ${RebootCommand.POWER_OFF | 0})))`,
  /** It tells the host that its writes are over, and runs until it is stopped. */
  STAY: `(drop (call $open (i32.const ${DONE_AT}) (i32.const ${DONE_FILE.length}) (i32.const ${O_CREAT})))
    (loop $on (drop (call $yield)) (br $on))`,
} as const

/** PID 1 writes `size` bytes to its console or to `terminal`, which it waits for. */
export function consoleWriterWat(size: number, ending: string, terminal?: string) {
  const path = terminal ?? ""
  const target = terminal
    ? `(loop $wait
        (br_if $wait (call $open (i32.const ${PATHS}) (i32.const ${path.length}) (i32.const 0))))
      (local.set $fd (i32.load (i32.const ${OPENED})))`
    : `(local.set $fd (i32.const ${CONSOLE_FD}))`
  return `(module
      (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "sched_yield" (func $yield (result i32)))
      (import "runtime_proc" "reboot" (func $reboot (param i32) (result i32)))
      (memory (export "memory") 4)
      (data (i32.const ${PATHS}) "${path}")
      (data (i32.const ${DONE_AT}) "${DONE_FILE}")
      (func $open (param $path i32) (param $length i32) (param $flags i32) (result i32)
        (call $path_open (i32.const ${ROOT_FD}) (i32.const 0) (local.get $path) (local.get $length)
          (local.get $flags) (i64.const ${RIGHT_FD_READ | RIGHT_FD_WRITE}) (i64.const 0)
          (i32.const 0) (i32.const ${OPENED})))
      (func (export "_start") (local $fd i32) (local $at i32)
        (loop $fill
          (i32.store8 (i32.add (i32.const ${TEXT}) (local.get $at))
            (i32.add (i32.const ${FIRST_CHAR})
              (i32.rem_u (i32.mul (local.get $at) (i32.const 7)) (i32.const ${CHARS}))))
          (br_if $fill (i32.lt_u (local.tee $at (i32.add (local.get $at) (i32.const 1)))
            (i32.const ${size}))))
        ${target}
        (local.set $at (i32.const 0))
        (loop $more
          (i32.store (i32.const ${IOVEC}) (i32.add (i32.const ${TEXT}) (local.get $at)))
          (i32.store (i32.const ${IOVEC + 4}) (i32.sub (i32.const ${size}) (local.get $at)))
          (if (call $write (local.get $fd) (i32.const ${IOVEC}) (i32.const 1) (i32.const ${COUNT}))
            (then (unreachable)))
          (local.set $at (i32.add (local.get $at) (i32.load (i32.const ${COUNT}))))
          (br_if $more (i32.lt_u (local.get $at) (i32.const ${size}))))
        ${ending}))`
}
