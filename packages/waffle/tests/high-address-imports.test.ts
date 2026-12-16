import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { createRuntime } from "../runtime.js"
import { declareSharedMemoryPlatform, PAGE_BYTES } from "../memory/reservations.js"
import {
  PROGRAM_MAX_MEMORY_PAGES,
  SHARED_MEMORY_MAX_PAGES,
} from "../memory/shared-memory-limits.js"
import { CLOCK_MONOTONIC, FT_DIR, O_CREAT, O_TRUNC, WASI_AT_FDCWD } from "../core/wasi/constants.js"
import { EFAULT } from "../core/control/errno.js"
import { RIGHT_FD_READ, RIGHT_FD_SEEK, RIGHT_FD_TELL, RIGHTS_ALL } from "../core/rights.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { testCap } from "./subprocess-caps.js"

setDefaultTimeout(testCap(2))

// Every pointer, length and out-parameter these imports receive lies above 2 GiB, where a
// signed i32 reaches JavaScript as a negative number.
const HIGH = 0x8010_0000
const GROWN_PAGES = (HIGH + 0x10_0000) / PAGE_BYTES
// Past the non-threaded default and the 32 MiB threaded one, so the declared maximum is kept.
const INITIAL_PAGES = PROGRAM_MAX_MEMORY_PAGES + 1
const GUEST = "/bin/high-address"
const FILE = "tmp/high-address.txt"
const LINK = "tmp/high-address-link"
const HOSTS = "etc/hosts"
const FIRST = "hello "
const SECOND = "above 2 GiB\n"
const AF_UNIX = 3
const SOCK_STREAM = 1
const FILESTAT_SIZE = 32
const EVENT_USERDATA = 7
// Synthetic files open read-only.
const READ_RIGHTS = RIGHT_FD_READ | RIGHT_FD_SEEK | RIGHT_FD_TELL

// Guest addresses: strings copied from low memory, then one slot per buffer or out-parameter.
const At = {
  file: HIGH,
  link: HIGH + 0x40,
  hosts: HIGH + 0x80,
  iovecs: HIGH + 0x100,
  first: HIGH + 0x200,
  second: HIGH + 0x210,
  fd: HIGH + 0x300,
  written: HIGH + 0x304,
  read: HIGH + 0x308,
  roflags: HIGH + 0x30c,
  seek: HIGH + 0x310,
  tell: HIGH + 0x318,
  fdstat: HIGH + 0x320,
  filestat: HIGH + 0x340,
  clock: HIGH + 0x380,
  resolution: HIGH + 0x388,
  random: HIGH + 0x390,
  argc: HIGH + 0x3c0,
  argvBytes: HIGH + 0x3c4,
  envc: HIGH + 0x3c8,
  envBytes: HIGH + 0x3cc,
  prestat: HIGH + 0x3d0,
  used: HIGH + 0x3d8,
  umask: HIGH + 0x3dc,
  cpus: HIGH + 0x3e0,
  realpathUsed: HIGH + 0x3e4,
  cwdUsed: HIGH + 0x3e8,
  hostsFd: HIGH + 0x3ec,
  pipe: HIGH + 0x3f0,
  sockets: HIGH + 0x3f8,
  buffer: HIGH + 0x400,
  argv: HIGH + 0x500,
  argvBuffer: HIGH + 0x540,
  environ: HIGH + 0x600,
  environBuffer: HIGH + 0x640,
  readdir: HIGH + 0x700,
  realpath: HIGH + 0x800,
  cwd: HIGH + 0x880,
  preopenName: HIGH + 0x900,
  subscription: HIGH + 0xa00,
  event: HIGH + 0xa40,
  readlink: HIGH + 0xb00,
  uname: HIGH + 0xc00,
  threadStarted: HIGH + 0xd00,
} as const

/** Low-memory data segments, copied above 2 GiB once memory has grown. */
const strings = [
  [At.file, FILE],
  [At.link, LINK],
  [At.hosts, HOSTS],
  [At.first, FIRST],
  [At.second, SECOND],
] as const
const LOW_STRINGS = 0x100
const LOW_STRING_STRIDE = 0x40

function u32(address: number): string {
  return `(i32.const ${address >>> 0})`
}

function copyStrings(): string {
  return strings
    .map(([high, text], index) => {
      const low = LOW_STRINGS + index * LOW_STRING_STRIDE
      return `(memory.copy ${u32(high)} (i32.const ${low}) (i32.const ${text.length}))`
    })
    .join("\n")
}

function dataSegments(): string {
  return strings
    .map(([, text], index) => {
      const low = LOW_STRINGS + index * LOW_STRING_STRIDE
      return `(data (i32.const ${low}) ${JSON.stringify(text)})`
    })
    .join("\n")
}

function iovec(index: number, address: number, length: number): string {
  const at = At.iovecs + index * 8
  return `(i32.store ${u32(at)} ${u32(address)}) (i32.store ${u32(at + 4)} (i32.const ${length}))`
}

/** Each numbered check prints `FAIL <n>` and continues; a passing run prints only SECOND. */
function checks(): string {
  const fileLength = FILE.length
  const fileBytes = FIRST.length + SECOND.length
  const pwriteOffset = 100
  return `
    ;; Preview 1: argument and environment vectors.
    (call $ok (i32.const 1) (call $args_sizes_get ${u32(At.argc)} ${u32(At.argvBytes)}))
    (call $expect (i32.const 2) (i32.eq (i32.load ${u32(At.argc)}) (i32.const 2)))
    (call $ok (i32.const 3) (call $args_get ${u32(At.argv)} ${u32(At.argvBuffer)}))
    (call $expect (i32.const 4)
      (i32.eq (i32.load8_u (i32.load ${u32(At.argv + 4)})) (i32.const ${"x".charCodeAt(0)})))
    (call $ok (i32.const 5) (call $environ_sizes_get ${u32(At.envc)} ${u32(At.envBytes)}))
    (call $ok (i32.const 6) (call $environ_get ${u32(At.environ)} ${u32(At.environBuffer)}))
    (call $expect (i32.const 7)
      (i32.eq (i32.load8_u (i32.load ${u32(At.environ)})) (i32.const ${"A".charCodeAt(0)})))

    ;; Preview 1: clocks and randomness.
    (call $ok (i32.const 8)
      (call $clock_time_get (i32.const ${CLOCK_MONOTONIC}) (i64.const 1) ${u32(At.clock)}))
    (call $expect (i32.const 9) (i64.ne (i64.load ${u32(At.clock)}) (i64.const 0)))
    (call $ok (i32.const 10)
      (call $clock_res_get (i32.const ${CLOCK_MONOTONIC}) ${u32(At.resolution)}))
    (call $ok (i32.const 11) (call $random_get ${u32(At.random)} (i32.const 32)))
    (call $expect (i32.const 12)
      (i64.ne (i64.or (i64.load ${u32(At.random)}) (i64.load ${u32(At.random + 8)})) (i64.const 0)))

    ;; Preview 1: descriptor status, the cwd pseudo-descriptor and the root preopen.
    (call $ok (i32.const 13) (call $fd_fdstat_get (i32.const 1) ${u32(At.fdstat)}))
    (call $ok (i32.const 14) (call $fd_fdstat_get ${u32(WASI_AT_FDCWD)} ${u32(At.fdstat)}))
    (call $expect (i32.const 15) (i32.eq (i32.load8_u ${u32(At.fdstat)}) (i32.const ${FT_DIR})))
    (call $ok (i32.const 16) (call $fd_prestat_get (i32.const 3) ${u32(At.prestat)}))
    (call $ok (i32.const 17)
      (call $fd_prestat_dir_name (i32.const 3) ${u32(At.preopenName)} (i32.const 1)))
    (call $expect (i32.const 18)
      (i32.eq (i32.load8_u ${u32(At.preopenName)}) (i32.const ${"/".charCodeAt(0)})))

    ;; Preview 1: path_open and regular-file iovec I/O.
    (call $ok (i32.const 19)
      (call $path_open (i32.const 3) (i32.const 0) ${u32(At.file)} (i32.const ${fileLength})
        (i32.const ${O_CREAT | O_TRUNC}) (i64.const ${RIGHTS_ALL}) (i64.const ${RIGHTS_ALL})
        (i32.const 0) ${u32(At.fd)}))
    (local.set $fd (i32.load ${u32(At.fd)}))
    ${iovec(0, At.first, FIRST.length)}
    ${iovec(1, At.second, SECOND.length)}
    (call $ok (i32.const 20)
      (call $fd_write (local.get $fd) ${u32(At.iovecs)} (i32.const 2) ${u32(At.written)}))
    (call $expect (i32.const 21) (i32.eq (i32.load ${u32(At.written)}) (i32.const ${fileBytes})))
    (call $ok (i32.const 22)
      (call $fd_seek (local.get $fd) (i64.const 0) (i32.const 0) ${u32(At.seek)}))
    (call $expect (i32.const 23) (i64.eq (i64.load ${u32(At.seek)}) (i64.const 0)))
    ${iovec(0, At.buffer, 64)}
    (call $ok (i32.const 24)
      (call $fd_read (local.get $fd) ${u32(At.iovecs)} (i32.const 1) ${u32(At.read)}))
    (call $expect (i32.const 25) (i32.eq (i32.load ${u32(At.read)}) (i32.const ${fileBytes})))
    (call $expect (i32.const 26)
      (i32.eq (i32.load8_u ${u32(At.buffer + FIRST.length)}) (i32.const ${SECOND.charCodeAt(0)})))
    (call $ok (i32.const 27) (call $fd_tell (local.get $fd) ${u32(At.tell)}))
    (call $expect (i32.const 28) (i64.eq (i64.load ${u32(At.tell)}) (i64.const ${fileBytes})))
    ${iovec(0, At.second, SECOND.length)}
    (call $ok (i32.const 29)
      (call $fd_pwrite (local.get $fd) ${u32(At.iovecs)} (i32.const 1)
        (i64.const ${pwriteOffset}) ${u32(At.written)}))
    (call $expect (i32.const 30)
      (i32.eq (i32.load ${u32(At.written)}) (i32.const ${SECOND.length})))
    ${iovec(0, At.buffer, SECOND.length)}
    (i32.store8 ${u32(At.buffer)} (i32.const 0))
    (call $ok (i32.const 31)
      (call $fd_pread (local.get $fd) ${u32(At.iovecs)} (i32.const 1)
        (i64.const ${pwriteOffset}) ${u32(At.read)}))
    (call $expect (i32.const 32) (i32.eq (i32.load ${u32(At.read)}) (i32.const ${SECOND.length})))
    (call $expect (i32.const 33)
      (i32.eq (i32.load8_u ${u32(At.buffer)}) (i32.const ${SECOND.charCodeAt(0)})))
    (call $ok (i32.const 34) (call $fd_filestat_get (local.get $fd) ${u32(At.filestat)}))
    (call $expect (i32.const 35)
      (i64.eq (i64.load ${u32(At.filestat + FILESTAT_SIZE)})
        (i64.const ${pwriteOffset + SECOND.length})))

    ;; Preview 1: path metadata, directory listing and symlinks.
    (call $ok (i32.const 36)
      (call $path_filestat_get (i32.const 3) (i32.const 0) ${u32(At.file)}
        (i32.const ${fileLength}) ${u32(At.filestat)}))
    (call $expect (i32.const 37)
      (i64.eq (i64.load ${u32(At.filestat + FILESTAT_SIZE)})
        (i64.const ${pwriteOffset + SECOND.length})))
    (call $ok (i32.const 38)
      (call $fd_readdir (i32.const 3) ${u32(At.readdir)} (i32.const 256) (i64.const 0)
        ${u32(At.used)}))
    (call $expect (i32.const 39) (i32.ne (i32.load ${u32(At.used)}) (i32.const 0)))
    (call $ok (i32.const 40)
      (call $path_symlink ${u32(At.file)} (i32.const ${fileLength}) (i32.const 3)
        ${u32(At.link)} (i32.const ${LINK.length})))
    (call $ok (i32.const 41)
      (call $path_readlink (i32.const 3) ${u32(At.link)} (i32.const ${LINK.length})
        ${u32(At.readlink)} (i32.const 64) ${u32(At.used)}))
    (call $expect (i32.const 42) (i32.eq (i32.load ${u32(At.used)}) (i32.const ${fileLength})))

    ;; Preview 1: a synthetic file reads through its own pread, seek and tell paths.
    (call $ok (i32.const 43)
      (call $path_open (i32.const 3) (i32.const 0) ${u32(At.hosts)} (i32.const ${HOSTS.length})
        (i32.const 0) (i64.const ${READ_RIGHTS}) (i64.const 0) (i32.const 0) ${u32(At.hostsFd)}))
    ${iovec(0, At.buffer, 64)}
    (call $ok (i32.const 44)
      (call $fd_pread (i32.load ${u32(At.hostsFd)}) ${u32(At.iovecs)} (i32.const 1) (i64.const 0)
        ${u32(At.read)}))
    (call $expect (i32.const 45) (i32.ne (i32.load ${u32(At.read)}) (i32.const 0)))
    (call $ok (i32.const 46)
      (call $fd_seek (i32.load ${u32(At.hostsFd)}) (i64.const 1) (i32.const 0) ${u32(At.seek)}))
    (call $expect (i32.const 47) (i64.eq (i64.load ${u32(At.seek)}) (i64.const 1)))
    (call $ok (i32.const 48) (call $fd_tell (i32.load ${u32(At.hostsFd)}) ${u32(At.tell)}))
    (call $expect (i32.const 49) (i64.eq (i64.load ${u32(At.tell)}) (i64.const 1)))

    ;; Preview 1: poll_oneoff with a zero-timeout clock subscription.
    (i64.store ${u32(At.subscription)} (i64.const ${EVENT_USERDATA}))
    (i32.store8 ${u32(At.subscription + 8)} (i32.const 0))
    (i32.store ${u32(At.subscription + 16)} (i32.const ${CLOCK_MONOTONIC}))
    (i64.store ${u32(At.subscription + 24)} (i64.const 0))
    (i64.store ${u32(At.subscription + 32)} (i64.const 0))
    (i32.store16 ${u32(At.subscription + 40)} (i32.const 0))
    (call $ok (i32.const 50)
      (call $poll_oneoff ${u32(At.subscription)} ${u32(At.event)} (i32.const 1) ${u32(At.used)}))
    (call $expect (i32.const 51) (i32.eq (i32.load ${u32(At.used)}) (i32.const 1)))
    (call $expect (i32.const 52) (i64.eq (i64.load ${u32(At.event)}) (i64.const ${EVENT_USERDATA})))

    ;; runtime_fs.
    (call $ok (i32.const 53)
      (call $path_realpath (i32.const 3) ${u32(At.file)} (i32.const ${fileLength})
        ${u32(At.realpath)} (i32.const 64) ${u32(At.realpathUsed)}))
    (call $expect (i32.const 54)
      (i32.eq (i32.load ${u32(At.realpathUsed)}) (i32.const ${fileLength + 1})))
    (call $ok (i32.const 55) (call $getcwd ${u32(At.cwd)} (i32.const 64) ${u32(At.cwdUsed)}))
    (call $ok (i32.const 56) (call $umask (i32.const 18) ${u32(At.umask)}))
    (call $ok (i32.const 57) (call $nprocessors ${u32(At.cpus)}))
    (call $expect (i32.const 58) (i32.ne (i32.load ${u32(At.cpus)}) (i32.const 0)))
    (call $ok (i32.const 59) (call $uname_release ${u32(At.uname)} (i32.const 64)))

    ;; runtime_proc: a pipe through the byte read/write imports.
    (call $ok (i32.const 60) (call $pipe ${u32(At.pipe)}))
    (call $expect (i32.const 61)
      (i32.eq (call $write (i32.load ${u32(At.pipe + 4)}) ${u32(At.first)}
        (i32.const ${FIRST.length})) (i32.const ${FIRST.length})))
    (call $expect (i32.const 62)
      (i32.eq (call $read (i32.load ${u32(At.pipe)}) ${u32(At.buffer)} (i32.const 64))
        (i32.const ${FIRST.length})))

    ;; runtime_net and the Preview 1 socket calls.
    (call $ok (i32.const 63)
      (call $socketpair (i32.const ${AF_UNIX}) (i32.const ${SOCK_STREAM}) (i32.const 0)
        ${u32(At.sockets)}))
    ${iovec(0, At.first, FIRST.length)}
    (call $ok (i32.const 64)
      (call $sock_send (i32.load ${u32(At.sockets + 4)}) ${u32(At.iovecs)} (i32.const 1)
        (i32.const 0) ${u32(At.written)}))
    ${iovec(0, At.buffer, 64)}
    (call $ok (i32.const 65)
      (call $sock_recv (i32.load ${u32(At.sockets)}) ${u32(At.iovecs)} (i32.const 1)
        (i32.const 0) ${u32(At.read)} ${u32(At.roflags)}))
    (call $expect (i32.const 66) (i32.eq (i32.load ${u32(At.read)}) (i32.const ${FIRST.length})))

    ;; An iovec count with the top bit set is a huge unsigned count, not a negative one.
    (call $expect (i32.const 67)
      (i32.eq (call $fd_write (local.get $fd) ${u32(At.iovecs)} ${u32(0x8000_0000)} ${u32(At.written)})
        (i32.const ${EFAULT})))

    ;; Stdout is a stream: its iovecs and result sit above 2 GiB too.
    ${iovec(0, At.second, SECOND.length)}
    (call $ok (i32.const 68)
      (call $fd_write (i32.const 1) ${u32(At.iovecs)} (i32.const 1) ${u32(At.written)}))
  `
}

function guestWat(threaded: boolean): string {
  const threadImport = threaded
    ? `(import "wasi" "thread-spawn" (func $thread_spawn (param i32) (result i32)))
       (import "wasi_snapshot_preview1" "sched_yield" (func $sched_yield (result i32)))`
    : ""
  // A thread joins the grown memory and receives a start argument above 2 GiB.
  const threadCheck = threaded
    ? `(call $expect (i32.const 69) (i32.gt_s (call $thread_spawn ${u32(At.threadStarted)}) (i32.const 0)))
       (block $started
         (loop $wait
           (br_if $started (i32.atomic.load ${u32(At.threadStarted)}))
           (drop (call $sched_yield))
           (br $wait)))`
    : ""
  const threadExport = threaded
    ? `(func (export "wasi_thread_start") (param $tid i32) (param $arg i32)
         (i32.atomic.store (local.get $arg) (i32.const 1)))`
    : ""
  return `(module
  (import "env" "memory" (memory ${INITIAL_PAGES} ${SHARED_MEMORY_MAX_PAGES} shared))
  ${threadImport}
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $args_sizes_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_get" (func $args_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "environ_sizes_get" (func $environ_sizes_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "environ_get" (func $environ_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "clock_time_get" (func $clock_time_get (param i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "clock_res_get" (func $clock_res_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "random_get" (func $random_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_fdstat_get" (func $fd_fdstat_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_prestat_get" (func $fd_prestat_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_prestat_dir_name" (func $fd_prestat_dir_name (param i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_seek" (func $fd_seek (param i32 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_tell" (func $fd_tell (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_pwrite" (func $fd_pwrite (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_pread" (func $fd_pread (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_filestat_get" (func $fd_filestat_get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_filestat_get" (func $path_filestat_get (param i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_readdir" (func $fd_readdir (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_symlink" (func $path_symlink (param i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_readlink" (func $path_readlink (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "poll_oneoff" (func $poll_oneoff (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "sock_send" (func $sock_send (param i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "sock_recv" (func $sock_recv (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (import "runtime_fs" "path_realpath" (func $path_realpath (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_fs" "getcwd" (func $getcwd (param i32 i32 i32) (result i32)))
  (import "runtime_fs" "umask" (func $umask (param i32 i32) (result i32)))
  (import "runtime_fs" "nprocessors" (func $nprocessors (param i32) (result i32)))
  (import "runtime_fs" "uname_release" (func $uname_release (param i32 i32) (result i32)))
  (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
  (import "runtime_proc" "read" (func $read (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "write" (func $write (param i32 i32 i32) (result i32)))
  (import "runtime_net" "socketpair" (func $socketpair (param i32 i32 i32 i32) (result i32)))
  ${dataSegments()}
  (data (i32.const 0x40) "FAIL 00\\n")
  (global $failed (mut i32) (i32.const 0))
  (func $expect (param $id i32) (param $ok i32)
    (if (local.get $ok) (then (return)))
    (global.set $failed (i32.const 1))
    (i32.store8 (i32.const 0x45) (i32.add (i32.const 48) (i32.div_u (local.get $id) (i32.const 10))))
    (i32.store8 (i32.const 0x46) (i32.add (i32.const 48) (i32.rem_u (local.get $id) (i32.const 10))))
    (i32.store (i32.const 0x20) (i32.const 0x40))
    (i32.store (i32.const 0x24) (i32.const 8))
    (drop (call $fd_write (i32.const 1) (i32.const 0x20) (i32.const 1) (i32.const 0x28))))
  (func $ok (param $id i32) (param $errno i32)
    (call $expect (local.get $id) (i32.eqz (local.get $errno))))
  (func (export "_start")
    (local $fd i32)
    (drop (memory.grow (i32.const ${GROWN_PAGES - INITIAL_PAGES})))
    (if (i32.ne (memory.size) (i32.const ${GROWN_PAGES})) (then (call $proc_exit (i32.const 100))))
    ${copyStrings()}
    ${checks()}
    ${threadCheck}
    (call $proc_exit (global.get $failed)))
  ${threadExport})`
}

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function runGuest(threaded: boolean) {
  const runtime = createRuntime({
    sharedMemory: declareSharedMemoryPlatform({ kind: "unbounded" }),
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      preview1: new URL("../browser/preview1-worker.ts", import.meta.url),
    },
    filesystem: { storage: "memory" },
  })
  cleanups.push(() => runtime.dispose())
  await runtime.filesystem.mkdirp("/bin")
  await runtime.filesystem.mkdirp("/tmp")
  const wasm = await compileWat("high-address.wat", guestWat(threaded))
  await runtime.filesystem.writeFile(GUEST, wasm, { mode: 0o755 })
  return runtime.run(GUEST, ["x"], {
    env: { A: "1" },
    stdout: { limitBytes: 4096 },
    stderr: { limitBytes: 4096 },
  })
}

describe("host imports take guest addresses above 2 GiB", () => {
  for (const threaded of [false, true]) {
    test(threaded ? "threaded guest" : "non-threaded shared-memory guest", async () => {
      const run = await runGuest(threaded)
      const stdout = new TextDecoder().decode(run.stdout.bytes)
      const stderr = new TextDecoder().decode(run.stderr.bytes)
      expect({ stdout, stderr }).toEqual({ stdout: SECOND, stderr: "" })
      expect(run.exit).toMatchObject({ kind: "exited", code: 0 })
    })
  }
})
