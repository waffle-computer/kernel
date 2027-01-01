/** Small programs for the terminals of a page. They are text here, so no compiler for C is needed. */
import wabt from "wabt"

const WRITE = `(import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))`
const READ = `(import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))`
const EXIT = `(import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))`
const OPEN = `(import "wasi_snapshot_preview1" "path_open"
  (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))`
const TTY = `(import "runtime_proc" "tty_ioctl" (func $ioctl (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "signal" (func $signal (param i32 i32) (result i32)))
  (import "runtime_proc" "claim_signal" (func $claim (param i32) (result i32)))`

/** `struct iovec` is at 16, and the number of bytes that went through at 24. */
const say = (fd: string, at: number, length: number): string => `
  (i32.store (i32.const 16) (i32.const ${at}))
  (i32.store (i32.const 20) (i32.const ${length}))
  (if (call $write ${fd} (i32.const 16) (i32.const 1) (i32.const 24)) (then (call $exit (i32.const 9))))`

export const FLOOD_BYTES = 400_000
const TIOCGWINSZ = 0x5413
const SIGWINCH = 28
const HANDLED = 2

const TEXTS = {
  noop: `(module (memory (export "memory") 1) (func (export "_start")))`,
  /** Prints one line that it reads. */
  "echo-line": `(module ${READ} ${WRITE} ${EXIT}
    (memory (export "memory") 1)
    (func (export "_start")
      (i32.store (i32.const 16) (i32.const 1024))
      (i32.store (i32.const 20) (i32.const 64))
      (if (call $read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 24)) (then (call $exit (i32.const 8))))
      (i32.store (i32.const 20) (i32.load (i32.const 24)))
      (if (call $write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 28)) (then (call $exit (i32.const 9))))))`,
  /** Says that it runs, and then does so until a signal ends it. */
  loops: `(module ${WRITE} ${EXIT}
    (memory (export "memory") 1)
    (data (i32.const 128) "loops\\n")
    (func (export "_start") ${say("(i32.const 1)", 128, 6)}
      (loop $on (br $on))))`,
  /** Writes letters until all are through. */
  floods: `(module ${WRITE} ${EXIT}
    (memory (export "memory") 8)
    (func (export "_start") (local $at i32)
      (loop $fill
        (i32.store8 (i32.add (i32.const 1024) (local.get $at))
          (i32.add (i32.const 97) (i32.rem_u (local.get $at) (i32.const 26))))
        (local.set $at (i32.add (local.get $at) (i32.const 1)))
        (br_if $fill (i32.lt_u (local.get $at) (i32.const ${FLOOD_BYTES}))))
      (local.set $at (i32.const 0))
      (loop $more
        (i32.store (i32.const 16) (i32.add (i32.const 1024) (local.get $at)))
        (i32.store (i32.const 20) (i32.sub (i32.const ${FLOOD_BYTES}) (local.get $at)))
        (if (call $write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24)) (then (call $exit (i32.const 9))))
        (local.set $at (i32.add (local.get $at) (i32.load (i32.const 24))))
        (br_if $more (i32.lt_u (local.get $at) (i32.const ${FLOOD_BYTES}))))))`,
  /** Has only `/dev/tty`. Says its first size, and then that it has heard of a new one, 37 rows and 111 columns. */
  resized: `(module ${WRITE} ${OPEN} ${EXIT} ${TTY}
    (memory (export "memory") 1)
    (data (i32.const 128) "dev/tty")
    (data (i32.const 160) "24 by 80\\n")
    (data (i32.const 192) "resized\\n")
    (func (export "_start") (local $fd i32)
      (if (call $open (i32.const 3) (i32.const 0) (i32.const 128) (i32.const 7) (i32.const 0)
            (i64.const 0x1fffffff) (i64.const 0) (i32.const 0) (i32.const 64))
        (then (call $exit (i32.const 10))))
      (local.set $fd (i32.load (i32.const 64)))
      (if (call $ioctl (local.get $fd) (i32.const ${TIOCGWINSZ}) (i32.const 96)) (then (call $exit (i32.const 11))))
      (if (i32.ne (i32.load (i32.const 96)) (i32.const ${24 | (80 << 16)})) (then (call $exit (i32.const 12))))
      (drop (call $signal (i32.const ${SIGWINCH}) (i32.const ${HANDLED})))
      ${say("(local.get $fd)", 160, 9)}
      (loop $wait (br_if $wait (i32.ne (call $claim (i32.const 224)) (i32.const ${SIGWINCH}))))
      (drop (call $ioctl (local.get $fd) (i32.const ${TIOCGWINSZ}) (i32.const 96)))
      (if (i32.ne (i32.load (i32.const 96)) (i32.const ${37 | (111 << 16)})) (then (call $exit (i32.const 13))))
      ${say("(local.get $fd)", 192, 8)}
      (loop $on (br $on))))`,
} as const
export type ProgramName = keyof typeof TEXTS

/** Compiles one of them. */
export async function bytesOf(name: ProgramName): Promise<Uint8Array<ArrayBuffer>> {
  const parsed = (await wabt()).parseWat(`${name}.wat`, TEXTS[name])
  try {
    return new Uint8Array(parsed.toBinary({}).buffer.slice())
  } finally {
    parsed.destroy()
  }
}
