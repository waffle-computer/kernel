import { compileWat } from "./preview1-runtime.js"

export const hardwareImports = `
  (import "runtime_audio" "open" (func $audio (param i32 i32) (result i32)))
  (import "runtime_media" "open" (func $media (param i32 i32) (result i32)))`

const playback = `
  (i32.store (i32.const 4) (i32.const 2))
  (i32.store (i32.const 8) (i32.const 48000))
  (if (call $audio (i32.const 0) (i32.const 32)) (then unreachable))
  (if (call $media (i32.const 0) (i32.const 64)) (then unreachable))`

const close = `
  (if (call $status (i32.load (i32.const 32)) (i32.const 128)) (then unreachable))
  (if (call $release (i32.load (i32.const 32))) (then unreachable))
  (if (call $close (i32.load (i32.const 64))) (then unreachable))`

/** A sibling opens both services, then the main thread uses the shared IDs. */
export function hardwareGuest(open = playback, finish = close, threaded = false) {
  const shared = `
    (import "env" "memory" (memory 1 4 shared))
    (import "wasi" "thread-spawn" (func $spawn (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "sched_yield" (func $yield (result i32)))`
  const threads = `
    (func (export "wasi_thread_start") (param i32 i32)
      ${open}
      (i32.atomic.store (i32.const 256) (i32.const 1)))
    (func (export "_start")
      (if (i32.lt_s (call $spawn (i32.const 1)) (i32.const 0)) (then unreachable))
      (loop $waiting
        (drop (call $yield))
        (br_if $waiting (i32.eqz (i32.atomic.load (i32.const 256)))))
      ${finish})`
  return compileWat(
    "hardware.wat",
    `(module
    ${hardwareImports}
    (import "runtime_audio" "status" (func $status (param i32 i32) (result i32)))
    (import "runtime_audio" "close" (func $release (param i32) (result i32)))
    (import "runtime_media" "close" (func $close (param i32) (result i32)))
    ${threaded ? shared : '(memory (export "memory") 1 1)'}
    ${threaded ? threads : `(func (export "_start") ${open} ${finish})`})`,
  )
}

/**
 * Opens `streams` playback streams and expects `status` from each. With `hold`, it then reports on
 * stdout and keeps them until its input ends.
 */
export function playbackGuest({ streams = 1, channels = 2, status = 0, hold = false }) {
  const wait = `
      (i32.store (i32.const 128) (i32.const 64))
      (i32.store (i32.const 132) (i32.const 1))
      (if (call $write (i32.const 1) (i32.const 128) (i32.const 1) (i32.const 136)) (then unreachable))
      (if (call $read (i32.const 0) (i32.const 128) (i32.const 1) (i32.const 136)) (then unreachable))`
  return compileWat(
    "playback.wat",
    `(module
    (import "runtime_audio" "open" (func $open (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (func (export "_start") (local $left i32)
      (i32.store (i32.const 4) (i32.const ${channels}))
      (i32.store (i32.const 8) (i32.const 48000))
      (local.set $left (i32.const ${streams}))
      (loop $next
        (if (i32.ne (call $open (i32.const 0) (i32.const 32)) (i32.const ${status})) (then unreachable))
        (local.set $left (i32.sub (local.get $left) (i32.const 1)))
        (br_if $next (local.get $left)))
      ${hold ? wait : ""}))`,
  )
}
