import wabt from "wabt"

export const BOOT_CLOCK_PROBE = "/bin/boot-clock-probe"
export const BOOT_CLOCK_PARENT = "/bin/boot-clock-parent"
export const BOOT_CLOCK_CHILD = "/bin/boot-clock-child"

const NS_PER_MS = 1_000_000n
/** How long the parent runs before it starts the child, so their Workers start this far apart. */
export const PARENT_LEAD_NS = 300n * NS_PER_MS
/** The child's deadline: this far past its first reading. */
export const CHILD_DEADLINE_NS = 100n * NS_PER_MS

/** `clock-probe` output: two readings, then `/proc/uptime` and `/proc/self/stat` in fixed slots. */
export const ProbeLayout = {
  FIRST: 0,
  LAST: 8,
  UPTIME_LENGTH: 16,
  STAT_LENGTH: 20,
  UPTIME: 24,
  UPTIME_CAPACITY: 256,
  STAT: 24 + 256,
  STAT_CAPACITY: 1024,
  BYTES: 24 + 256 + 1024,
} as const

/** `clock-parent` output: six readings exchanged with its child over two pipes. */
export const RelayLayout = {
  CHILD_FIRST: 0,
  CHILD_DEADLINE: 8,
  PARENT_AFTER_CHILD: 16,
  PARENT_AT_DEADLINE: 24,
  CHILD_ECHO: 32,
  CHILD_AFTER_PARENT: 40,
  BYTES: 48,
} as const

const PROBE_OUT = 4096
const RELAY_OUT = 128
/** The parent's pipes: the first carries the child's readings back, the second the parent's. */
const FROM_CHILD = { read: 4, write: 5 }
const TO_CHILD = { read: 6, write: 7 }

function data(value: string): string {
  return Array.from(
    new TextEncoder().encode(value),
    (byte) => "\\" + byte.toString(16).padStart(2, "0"),
  ).join("")
}

const IMPORTS = `
  (import "wasi_snapshot_preview1" "clock_time_get" (func $clock (param i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $fd_close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))`

// Scratch: iovec at 0, transferred count at 8, poll subscription at 256, event at 320.
const HELPERS = `
  (func $now (param $ptr i32)
    (if (call $clock (i32.const 1) (i64.const 1) (local.get $ptr)) (then (call $exit (i32.const 90)))))
  (func $writeAll (param $fd i32) (param $ptr i32) (param $len i32)
    (loop $again
      (i32.store (i32.const 0) (local.get $ptr))
      (i32.store (i32.const 4) (local.get $len))
      (if (call $fd_write (local.get $fd) (i32.const 0) (i32.const 1) (i32.const 8))
        (then (call $exit (i32.const 91))))
      (local.set $ptr (i32.add (local.get $ptr) (i32.load (i32.const 8))))
      (local.set $len (i32.sub (local.get $len) (i32.load (i32.const 8))))
      (br_if $again (local.get $len))))
  (func $readAll (param $fd i32) (param $ptr i32) (param $len i32)
    (loop $again
      (i32.store (i32.const 0) (local.get $ptr))
      (i32.store (i32.const 4) (local.get $len))
      (if (call $fd_read (local.get $fd) (i32.const 0) (i32.const 1) (i32.const 8))
        (then (call $exit (i32.const 92))))
      (if (i32.eqz (i32.load (i32.const 8))) (then (call $exit (i32.const 93))))
      (local.set $ptr (i32.add (local.get $ptr) (i32.load (i32.const 8))))
      (local.set $len (i32.sub (local.get $len) (i32.load (i32.const 8))))
      (br_if $again (local.get $len))))
  (func $sleep (param $timeout i64) (param $abstime i32)
    (i32.store8 (i32.const 264) (i32.const 0))
    (i32.store (i32.const 272) (i32.const 1))
    (i64.store (i32.const 280) (local.get $timeout))
    (i64.store (i32.const 288) (i64.const 0))
    (i32.store16 (i32.const 296) (local.get $abstime))
    (if (call $poll (i32.const 256) (i32.const 320) (i32.const 1) (i32.const 352))
      (then (call $exit (i32.const 94)))))`

const PROBE_WAT = `(module ${IMPORTS}
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 1024) "proc/uptime")
  (data (i32.const 1040) "proc/self/stat")
  ${HELPERS}
  (func $slurp (param $path i32) (param $pathLen i32) (param $buf i32) (param $cap i32) (result i32)
    (local $fd i32)
    (local $total i32)
    (if (call $open (i32.const 3) (i32.const 1) (local.get $path) (local.get $pathLen)
          (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 16))
      (then (call $exit (i32.const 95))))
    (local.set $fd (i32.load (i32.const 16)))
    (loop $again
      (i32.store (i32.const 0) (i32.add (local.get $buf) (local.get $total)))
      (i32.store (i32.const 4) (i32.sub (local.get $cap) (local.get $total)))
      (if (call $fd_read (local.get $fd) (i32.const 0) (i32.const 1) (i32.const 8))
        (then (call $exit (i32.const 96))))
      (local.set $total (i32.add (local.get $total) (i32.load (i32.const 8))))
      (br_if $again (i32.and
        (i32.ne (i32.load (i32.const 8)) (i32.const 0))
        (i32.lt_u (local.get $total) (local.get $cap)))))
    (drop (call $fd_close (local.get $fd)))
    (local.get $total))
  (func (export "_start")
    (call $now (i32.const ${PROBE_OUT + ProbeLayout.FIRST}))
    (i32.store (i32.const ${PROBE_OUT + ProbeLayout.UPTIME_LENGTH})
      (call $slurp (i32.const 1024) (i32.const 11)
        (i32.const ${PROBE_OUT + ProbeLayout.UPTIME}) (i32.const ${ProbeLayout.UPTIME_CAPACITY})))
    (i32.store (i32.const ${PROBE_OUT + ProbeLayout.STAT_LENGTH})
      (call $slurp (i32.const 1040) (i32.const 14)
        (i32.const ${PROBE_OUT + ProbeLayout.STAT}) (i32.const ${ProbeLayout.STAT_CAPACITY})))
    (call $now (i32.const ${PROBE_OUT + ProbeLayout.LAST}))
    (call $writeAll (i32.const 1) (i32.const ${PROBE_OUT}) (i32.const ${ProbeLayout.BYTES}))))`

const CHILD_WAT = `(module ${IMPORTS}
  (memory (export "memory") 1)
  ${HELPERS}
  (func (export "_start")
    (call $now (i32.const ${RELAY_OUT + RelayLayout.CHILD_FIRST}))
    (i64.store (i32.const ${RELAY_OUT + RelayLayout.CHILD_DEADLINE})
      (i64.add (i64.load (i32.const ${RELAY_OUT + RelayLayout.CHILD_FIRST}))
        (i64.const ${CHILD_DEADLINE_NS})))
    (call $writeAll (i32.const 1) (i32.const ${RELAY_OUT + RelayLayout.CHILD_FIRST}) (i32.const 16))
    (call $readAll (i32.const 0) (i32.const ${RELAY_OUT + RelayLayout.CHILD_ECHO}) (i32.const 8))
    (call $now (i32.const ${RELAY_OUT + RelayLayout.CHILD_AFTER_PARENT}))
    (call $writeAll (i32.const 1) (i32.const ${RELAY_OUT + RelayLayout.CHILD_ECHO}) (i32.const 16))))`

function parentWat(): string {
  const request = JSON.stringify({
    executable: BOOT_CLOCK_CHILD,
    argv: [BOOT_CLOCK_CHILD],
    env: {},
    cwd: "/",
    job: -1,
    fds: [
      { child: 0, parent: TO_CHILD.read },
      { child: 1, parent: FROM_CHILD.write },
      { child: 2, parent: 2 },
    ],
  })
  return `(module ${IMPORTS}
  (import "runtime_proc" "pipe2" (func $pipe2 (param i32 i32) (result i32)))
  (import "runtime_proc" "spawn" (func $spawn (param i32 i32) (result i32)))
  (import "runtime_proc" "job_of" (func $job_of (param i32) (result i32)))
  (import "runtime_proc" "wait_job" (func $wait_job (param i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 1024) "${data(request)}")
  ${HELPERS}
  (func $pipeAt (param $read i32) (param $write i32) (param $code i32)
    (if (call $pipe2 (i32.const 64) (i32.const 0)) (then (call $exit (local.get $code))))
    (if (i32.ne (i32.load (i32.const 64)) (local.get $read)) (then (call $exit (local.get $code))))
    (if (i32.ne (i32.load (i32.const 68)) (local.get $write)) (then (call $exit (local.get $code)))))
  (func (export "_start")
    (local $pid i32)
    (call $pipeAt (i32.const ${FROM_CHILD.read}) (i32.const ${FROM_CHILD.write}) (i32.const 80))
    (call $pipeAt (i32.const ${TO_CHILD.read}) (i32.const ${TO_CHILD.write}) (i32.const 81))
    (call $sleep (i64.const ${PARENT_LEAD_NS}) (i32.const 0))
    (local.set $pid (call $spawn (i32.const 1024) (i32.const ${request.length})))
    (if (i32.le_s (local.get $pid) (i32.const 0)) (then (call $exit (i32.const 82))))
    (call $readAll (i32.const ${FROM_CHILD.read}) (i32.const ${RELAY_OUT + RelayLayout.CHILD_FIRST}) (i32.const 16))
    (call $now (i32.const ${RELAY_OUT + RelayLayout.PARENT_AFTER_CHILD}))
    (call $sleep (i64.load (i32.const ${RELAY_OUT + RelayLayout.CHILD_DEADLINE})) (i32.const 1))
    (call $now (i32.const ${RELAY_OUT + RelayLayout.PARENT_AT_DEADLINE}))
    (call $writeAll (i32.const ${TO_CHILD.write}) (i32.const ${RELAY_OUT + RelayLayout.PARENT_AT_DEADLINE}) (i32.const 8))
    (call $readAll (i32.const ${FROM_CHILD.read}) (i32.const ${RELAY_OUT + RelayLayout.CHILD_ECHO}) (i32.const 16))
    (loop $wait
      (br_if $wait (i32.eq
        (call $wait_job (call $job_of (local.get $pid)) (i32.const 0) (i32.const 512))
        (i32.const -27))))
    (if (i64.ne (i64.load (i32.const 512)) (i64.const 0)) (then (call $exit (i32.const 83))))
    (call $writeAll (i32.const 1) (i32.const ${RELAY_OUT}) (i32.const ${RelayLayout.BYTES}))))`
}

/** The three guests by install path, compiled once. */
export async function compileBootClockGuests(): Promise<Map<string, Uint8Array<ArrayBuffer>>> {
  const compiler = await wabt()
  const sources: [string, string][] = [
    [BOOT_CLOCK_PROBE, PROBE_WAT],
    [BOOT_CLOCK_PARENT, parentWat()],
    [BOOT_CLOCK_CHILD, CHILD_WAT],
  ]
  return new Map(
    sources.map(([path, wat]) => {
      const module = compiler.parseWat(path, wat)
      try {
        return [path, new Uint8Array(module.toBinary({}).buffer)]
      } finally {
        module.destroy()
      }
    }),
  )
}
