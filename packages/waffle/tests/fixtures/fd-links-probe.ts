import { expect } from "bun:test"
import wabt from "wabt"
import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { createRuntime, type Runtime } from "../../runtime.js"
import { RIGHT_FD_FILESTAT_GET } from "../../core/rights.js"
import { O_PATH } from "../../core/wasi/constants.js"
import { TtyIoctl } from "../../proc/tty/table.js"
import { NET_DOMAIN_UNIX, NET_TYPE_STREAM } from "../../browser/net/socket-lane-layout.js"

/**
 * A guest that runs a list of descriptor and path calls and reports each one's errno and result,
 * so a test can compare `/proc/self/fd` link text, `fstat` and `stat` the way a C program would.
 * Registers hold descriptor numbers (and the pid) between steps; a path part `{ reg }` spells a
 * register's value in decimal.
 */
export type Reg = number
type PathPart = string | { readonly reg: Reg }
type ProbePath = string | readonly PathPart[]

export type ProbeStep =
  | { readonly op: "getpid"; readonly out: Reg }
  | { readonly op: "pipe"; readonly read: Reg; readonly write: Reg }
  | { readonly op: "socketpair"; readonly a: Reg; readonly b: Reg }
  | { readonly op: "setsid" }
  /** `posix_openpt` and `unlockpt`. */
  | { readonly op: "openpt"; readonly out: Reg }
  | { readonly op: "openPeer"; readonly master: Reg; readonly out: Reg }
  | { readonly op: "eventfd" | "timerfd" | "signalfd" | "epoll"; readonly out: Reg }
  | { readonly op: "memfd"; readonly name: string; readonly out: Reg }
  | {
      readonly op: "open"
      readonly path: ProbePath
      readonly out: Reg
      readonly rights: bigint
      readonly oflags?: number
      readonly nofollow?: boolean
    }
  /** `path_open_mode` with `O_PATH`: a path-only descriptor naming `path`. */
  | {
      readonly op: "openPath"
      readonly path: ProbePath
      readonly out: Reg
      readonly nofollow?: boolean
    }
  | { readonly op: "mkdir"; readonly path: ProbePath }
  | { readonly op: "unlink"; readonly path: ProbePath }
  | { readonly op: "symlink"; readonly target: ProbePath; readonly link: ProbePath }
  | { readonly op: "chdir"; readonly path: ProbePath }
  | { readonly op: "close"; readonly fd: Reg }
  /** `path_filestat_ext` from the root preopen: the 96-byte extended record. */
  | { readonly op: "stat"; readonly path: ProbePath; readonly nofollow?: boolean }
  | { readonly op: "fstat"; readonly fd: Reg }
  | { readonly op: "readlink"; readonly path: ProbePath }
  /** `readlink` of `path`, then `stat` of the text it returned, as musl's `ttyname_r` does. */
  | { readonly op: "statLink"; readonly path: ProbePath }
  | {
      readonly op: "access"
      readonly path: ProbePath
      readonly mode: number
      readonly nofollow?: boolean
    }
  | {
      readonly op: "coop"
      readonly path: ProbePath
      readonly rights: bigint
      /** The logical descriptor to confirm, a register holding it, or `null` for an ordinary open. */
      readonly expected: { readonly reg: Reg } | number | null
    }
  | { readonly op: "read"; readonly fd: Reg }
  /**
   * `path_statfs` from the root preopen: the 88-byte record, or `bufLen` bytes of buffer at `buf`.
   * `flags` passes raw lookup flags in place of the ones `nofollow` picks.
   */
  | {
      readonly op: "statfs"
      readonly path: ProbePath
      readonly nofollow?: boolean
      readonly flags?: number
      readonly buf?: number
      readonly bufLen?: number
    }
  | { readonly op: "fstatfs"; readonly fd: Reg; readonly buf?: number; readonly bufLen?: number }
  /** `runtime_fs.sysinfo`: the 64-byte record. */
  | { readonly op: "sysinfo"; readonly buf?: number; readonly bufLen?: number }
  /** `path_mkfifo` from the root preopen. */
  | { readonly op: "mkfifo"; readonly path: ProbePath }
  /** Records `length` bytes of guest memory at `at`. */
  | { readonly op: "peek"; readonly at: number; readonly length: number }

/** One step's outcome: a positive errno or 0, and the bytes it reported on success. */
export interface ProbeRecord {
  readonly errno: number
  readonly payload: Uint8Array
}

/** The parts of an extended filestat record a test compares. */
export interface ProbeStat {
  readonly dev: bigint
  readonly ino: bigint
  readonly filetype: number
  readonly mode: number
  readonly rdev: bigint
}

const ROOT_FD = 3
const LOOKUP_FOLLOW = 1
const FILESTAT_EXT_BYTES = 96
const STATFS_BYTES = 88
const SYSINFO_BYTES = 64
const FIFO_MODE = 0o644
const MAX_TEXT = 1024
const TIMERFD_MONOTONIC = 1
const SIGNALFD_NEW = -1

// Memory layout (bytes). Strings start at STRINGS; registers and buffers follow in page 1.
const STRINGS = 1024
const PATH = 65536
const SAVED = PATH + 2048
const DIGITS = SAVED + 2048
const RESULT = DIGITS + 64
const ARG = RESULT + 16
const STAT = ARG + 16
const TEXT = STAT + 128
const REGS = TEXT + MAX_TEXT + 16
const IOV = REGS + 256
const OUT = 131072
const PAGES = 4
const WASM_PAGE_BYTES = 65536
/** Where the probe's guest memory ends: the first address a call may not write. */
export const PROBE_MEMORY_BYTES = PAGES * WASM_PAGE_BYTES

const encoder = new TextEncoder()

class StringTable {
  private readonly offsets = new Map<string, number>()
  private next = STRINGS
  ref(value: string): string {
    const bytes = encoder.encode(value)
    let at = this.offsets.get(value)
    if (at === undefined) {
      at = this.next
      this.offsets.set(value, at)
      this.next += bytes.byteLength + 1
    }
    return `(i32.const ${at}) (i32.const ${bytes.byteLength})`
  }
  data(): string {
    return Array.from(
      this.offsets,
      ([value, at]) => `(data (i32.const ${at}) "${watEscape(encoder.encode(value))}")`,
    ).join("\n  ")
  }
}

function watEscape(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => `\\${byte.toString(16).padStart(2, "0")}`).join("")
}

function reg(index: Reg): string {
  return `(i32.load (i32.const ${REGS + index * 4}))`
}

function setReg(index: Reg, value: string): string {
  return `(i32.store (i32.const ${REGS + index * 4}) ${value})`
}

function buildPath(strings: StringTable, path: ProbePath): string {
  const parts = typeof path === "string" ? [path] : path
  const steps = parts.map((part) =>
    typeof part === "string"
      ? `(call $pbStr ${strings.ref(part)})`
      : `(call $pbU32 ${reg(part.reg)})`,
  )
  return ["(global.set $pathLen (i32.const 0))"].concat(steps).join("\n    ")
}

const PATH_ARGS = `(i32.const ${PATH}) (global.get $pathLen)`

/** Records the errno in `$e` with the payload `onSuccess` adds when it is zero. */
function record(call: string, onSuccess = ""): string {
  return `(local.set $e ${call})
    (call $begin (local.get $e))
    (if (i32.eqz (local.get $e)) (then ${onSuccess}))
    (call $end)`
}

/** A call returning a value or a negative errno: the value goes to `onValue` with `$v` set. */
function recordValue(call: string, onValue: string): string {
  return `(local.set $v ${call})
    (local.set $e (call $negErrno (local.get $v)))
    (call $begin (local.get $e))
    (if (i32.eqz (local.get $e)) (then ${onValue}))
    (call $end)`
}

const PUT_STAT = `(call $putBytes (i32.const ${STAT}) (i32.const ${FILESTAT_EXT_BYTES}))`
/** A statistics call's buffer address and length: `STAT` and the record size unless overridden. */
function recordBuffer(
  step: { readonly buf?: number; readonly bufLen?: number },
  bytes: number,
): string {
  return `(i32.const ${step.buf ?? STAT}) (i32.const ${step.bufLen ?? bytes})`
}

/** Records `bytes` of the record a statistics call wrote at `STAT`. */
function putRecord(bytes: number): string {
  return `(call $putBytes (i32.const ${STAT}) (i32.const ${bytes}))`
}
const PUT_TEXT = `(call $putBytes (i32.const ${TEXT}) (i32.load (i32.const ${RESULT})))`

/** `path_open_cooperative`'s `expected_alias`: `-1` asks for an ordinary open. */
function expectedAlias(expected: Extract<ProbeStep, { op: "coop" }>["expected"]): string {
  if (expected === null) return "(i64.const -1)"
  if (typeof expected === "number") return `(i64.const ${expected})`
  return `(i64.extend_i32_u ${reg(expected.reg)})`
}

function lookupFlags(nofollow: boolean | undefined): number {
  return nofollow ? 0 : LOOKUP_FOLLOW
}

function stepCode(strings: StringTable, step: ProbeStep): string {
  switch (step.op) {
    case "getpid":
      return recordValue(
        "(call $getpid)",
        `${setReg(step.out, "(local.get $v)")} (call $putU32 (local.get $v))`,
      )
    case "pipe":
      return recordValue(
        `(call $pipe (i32.const ${RESULT}))`,
        `${setReg(step.read, `(i32.load (i32.const ${RESULT}))`)}
        ${setReg(step.write, `(i32.load (i32.const ${RESULT + 4}))`)}`,
      )
    case "socketpair":
      return record(
        `(call $socketpair (i32.const ${NET_DOMAIN_UNIX}) (i32.const ${NET_TYPE_STREAM}) (i32.const 0) (i32.const ${RESULT}))`,
        `${setReg(step.a, `(i32.load (i32.const ${RESULT}))`)}
        ${setReg(step.b, `(i32.load (i32.const ${RESULT + 4}))`)}`,
      )
    case "setsid":
      return recordValue("(call $setsid)", "")
    case "openpt":
      return recordValue(
        `(call $openpt (i32.const 0) (i32.const ${RESULT}))`,
        `${setReg(step.out, `(i32.load (i32.const ${RESULT}))`)}
        (i32.store (i32.const ${ARG}) (i32.const 0))
        (drop (call $ioctl ${reg(step.out)} (i32.const ${TtyIoctl.TIOCSPTLCK}) (i32.const ${ARG})))`,
      )
    case "openPeer":
      return recordValue(
        `(call $openPeer ${reg(step.master)} (i32.const 0) (i32.const ${RESULT}))`,
        setReg(step.out, `(i32.load (i32.const ${RESULT}))`),
      )
    case "eventfd":
      return recordValue(
        "(call $eventfd (i32.const 0) (i32.const 0))",
        setReg(step.out, "(local.get $v)"),
      )
    case "timerfd":
      return recordValue(
        `(call $timerfd (i32.const ${TIMERFD_MONOTONIC}) (i32.const 0))`,
        setReg(step.out, "(local.get $v)"),
      )
    case "signalfd":
      return recordValue(
        `(call $signalfd (i32.const ${SIGNALFD_NEW}) (i32.const ${ARG}) (i32.const 0))`,
        setReg(step.out, "(local.get $v)"),
      )
    case "epoll":
      return recordValue("(call $epoll (i32.const 0))", setReg(step.out, "(local.get $v)"))
    case "memfd":
      return record(
        `(call $memfd ${strings.ref(step.name)} (i32.const 0) (i32.const ${RESULT}))`,
        setReg(step.out, `(i32.load (i32.const ${RESULT}))`),
      )
    case "open":
      return `${buildPath(strings, step.path)}
    ${record(
      `(call $pathOpen (i32.const ${ROOT_FD}) (i32.const ${lookupFlags(step.nofollow)}) ${PATH_ARGS} (i32.const ${step.oflags ?? 0}) (i64.const ${step.rights}) (i64.const 0) (i32.const 0) (i32.const ${RESULT}))`,
      `${setReg(step.out, `(i32.load (i32.const ${RESULT}))`)} (call $putU32 ${reg(step.out)})`,
    )}`
    case "openPath":
      return `${buildPath(strings, step.path)}
    ${record(
      `(call $openMode (i32.const ${ROOT_FD}) (i32.const ${lookupFlags(step.nofollow)}) ${PATH_ARGS} (i32.const ${O_PATH}) (i64.const ${RIGHT_FD_FILESTAT_GET}) (i64.const 0) (i32.const 0) (i32.const 0) (i32.const ${RESULT}))`,
      `${setReg(step.out, `(i32.load (i32.const ${RESULT}))`)} (call $putU32 ${reg(step.out)})`,
    )}`
    case "mkdir":
      return `${buildPath(strings, step.path)}
    ${record(`(call $mkdir (i32.const ${ROOT_FD}) ${PATH_ARGS})`)}`
    case "unlink":
      return `${buildPath(strings, step.path)}
    ${record(`(call $unlink (i32.const ${ROOT_FD}) ${PATH_ARGS})`)}`
    case "symlink":
      return `${buildPath(strings, step.target)}
    (memory.copy (i32.const ${SAVED}) (i32.const ${PATH}) (global.get $pathLen))
    (local.set $saved (global.get $pathLen))
    ${buildPath(strings, step.link)}
    ${record(`(call $symlink (i32.const ${SAVED}) (local.get $saved) (i32.const ${ROOT_FD}) ${PATH_ARGS})`)}`
    case "chdir":
      return `${buildPath(strings, step.path)}
    ${record(`(call $chdir ${PATH_ARGS})`)}`
    case "close":
      return record(`(call $close ${reg(step.fd)})`)
    case "stat":
      return `${buildPath(strings, step.path)}
    ${record(
      `(call $statExt (i32.const ${ROOT_FD}) (i32.const ${lookupFlags(step.nofollow)}) ${PATH_ARGS} (i32.const ${STAT}) (i32.const ${FILESTAT_EXT_BYTES}))`,
      PUT_STAT,
    )}`
    case "fstat":
      return record(
        `(call $fstatExt ${reg(step.fd)} (i32.const ${STAT}) (i32.const ${FILESTAT_EXT_BYTES}))`,
        PUT_STAT,
      )
    case "readlink":
      return `${buildPath(strings, step.path)}
    ${record(
      `(call $readlink (i32.const ${ROOT_FD}) ${PATH_ARGS} (i32.const ${TEXT}) (i32.const ${MAX_TEXT}) (i32.const ${RESULT}))`,
      PUT_TEXT,
    )}`
    case "statLink":
      return `${buildPath(strings, step.path)}
    (local.set $e (call $readlink (i32.const ${ROOT_FD}) ${PATH_ARGS} (i32.const ${TEXT}) (i32.const ${MAX_TEXT}) (i32.const ${RESULT})))
    (if (i32.eqz (local.get $e))
      (then (local.set $e (call $statExt (i32.const ${ROOT_FD}) (i32.const ${LOOKUP_FOLLOW})
        (i32.const ${TEXT + 1}) (i32.sub (i32.load (i32.const ${RESULT})) (i32.const 1))
        (i32.const ${STAT}) (i32.const ${FILESTAT_EXT_BYTES})))))
    (call $begin (local.get $e))
    (if (i32.eqz (local.get $e)) (then ${PUT_STAT}))
    (call $end)`
    case "access":
      return `${buildPath(strings, step.path)}
    ${record(`(call $access (i32.const ${ROOT_FD}) ${PATH_ARGS} (i32.const ${step.mode}) (i32.const ${lookupFlags(step.nofollow)}))`)}`
    case "coop":
      return `${buildPath(strings, step.path)}
    ${record(
      `(call $coop (i32.const ${ROOT_FD}) (i32.const ${LOOKUP_FOLLOW}) ${PATH_ARGS} (i32.const 0) (i64.const ${step.rights}) (i64.const 0) (i32.const 0) ${expectedAlias(step.expected)} (i32.const ${RESULT}))`,
      `(call $putBytes (i32.const ${RESULT}) (i32.const 8))`,
    )}`
    case "read":
      return `(i32.store (i32.const ${IOV}) (i32.const ${TEXT}))
    (i32.store (i32.const ${IOV + 4}) (i32.const ${MAX_TEXT}))
    ${record(
      `(call $fdRead ${reg(step.fd)} (i32.const ${IOV}) (i32.const 1) (i32.const ${RESULT}))`,
      PUT_TEXT,
    )}`
    case "statfs":
      return `${buildPath(strings, step.path)}
    ${record(
      `(call $statfs (i32.const ${ROOT_FD}) (i32.const ${step.flags ?? lookupFlags(step.nofollow)}) ${PATH_ARGS} ${recordBuffer(step, STATFS_BYTES)})`,
      putRecord(STATFS_BYTES),
    )}`
    case "fstatfs":
      return record(
        `(call $fstatfs ${reg(step.fd)} ${recordBuffer(step, STATFS_BYTES)})`,
        putRecord(STATFS_BYTES),
      )
    case "sysinfo":
      return record(
        `(call $sysinfo ${recordBuffer(step, SYSINFO_BYTES)})`,
        putRecord(SYSINFO_BYTES),
      )
    case "mkfifo":
      return `${buildPath(strings, step.path)}
    ${record(`(call $mkfifo (i32.const ${ROOT_FD}) ${PATH_ARGS} (i32.const ${FIFO_MODE}))`)}`
    case "peek":
      return record(
        "(i32.const 0)",
        `(call $putBytes (i32.const ${step.at}) (i32.const ${step.length}))`,
      )
  }
}

/** Compile `steps` into a guest that writes one record per step to stdout. */
async function buildFdLinksProbe(steps: readonly ProbeStep[]): Promise<Uint8Array> {
  const strings = new StringTable()
  const body = steps.map((step) => stepCode(strings, step)).join("\n    ")
  const wat = `(module
  (import "wasi_snapshot_preview1" "path_open" (func $pathOpen (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_readlink" (func $readlink (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_symlink" (func $symlink (param i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_create_directory" (func $mkdir (param i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_unlink_file" (func $unlink (param i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $fdRead (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fdWrite (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (import "runtime_fs" "path_filestat_ext" (func $statExt (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_fs" "fd_filestat_ext" (func $fstatExt (param i32 i32 i32) (result i32)))
  (import "runtime_fs" "path_open_mode" (func $openMode (param i32 i32 i32 i32 i32 i64 i64 i32 i32 i32) (result i32)))
  (import "runtime_fs" "path_access" (func $access (param i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_fs" "path_open_cooperative" (func $coop (param i32 i32 i32 i32 i32 i64 i64 i32 i64 i32) (result i32)))
  (import "runtime_fs" "memfd_create" (func $memfd (param i32 i32 i32 i32) (result i32)))
  (import "runtime_fs" "chdir" (func $chdir (param i32 i32) (result i32)))
  (import "runtime_fs" "path_statfs" (func $statfs (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "runtime_fs" "fd_statfs" (func $fstatfs (param i32 i32 i32) (result i32)))
  (import "runtime_fs" "sysinfo" (func $sysinfo (param i32 i32) (result i32)))
  (import "runtime_fs" "path_mkfifo" (func $mkfifo (param i32 i32 i32 i32) (result i32)))
  (import "runtime_proc" "getpid" (func $getpid (result i32)))
  (import "runtime_proc" "pipe" (func $pipe (param i32) (result i32)))
  (import "runtime_proc" "setsid" (func $setsid (result i32)))
  (import "runtime_proc" "tty_openpt" (func $openpt (param i32 i32) (result i32)))
  (import "runtime_proc" "tty_open_peer" (func $openPeer (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "tty_ioctl" (func $ioctl (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "eventfd" (func $eventfd (param i32 i32) (result i32)))
  (import "runtime_proc" "timerfd_create" (func $timerfd (param i32 i32) (result i32)))
  (import "runtime_proc" "signalfd" (func $signalfd (param i32 i32 i32) (result i32)))
  (import "runtime_proc" "epoll_create1" (func $epoll (param i32) (result i32)))
  (import "runtime_net" "socketpair" (func $socketpair (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") ${PAGES})
  (global $pathLen (mut i32) (i32.const 0))
  (global $out (mut i32) (i32.const ${OUT}))
  (global $lenAt (mut i32) (i32.const 0))
  ${strings.data()}

  (func $pbStr (param $at i32) (param $len i32)
    (memory.copy (i32.add (i32.const ${PATH}) (global.get $pathLen)) (local.get $at) (local.get $len))
    (global.set $pathLen (i32.add (global.get $pathLen) (local.get $len))))
  (func $pbU32 (param $value i32)
    (local $n i32)
    (loop $digits
      (i32.store8 (i32.add (i32.const ${DIGITS}) (local.get $n))
        (i32.add (i32.const 48) (i32.rem_u (local.get $value) (i32.const 10))))
      (local.set $n (i32.add (local.get $n) (i32.const 1)))
      (local.set $value (i32.div_u (local.get $value) (i32.const 10)))
      (br_if $digits (local.get $value)))
    (loop $copy
      (local.set $n (i32.sub (local.get $n) (i32.const 1)))
      (i32.store8 (i32.add (i32.const ${PATH}) (global.get $pathLen))
        (i32.load8_u (i32.add (i32.const ${DIGITS}) (local.get $n))))
      (global.set $pathLen (i32.add (global.get $pathLen) (i32.const 1)))
      (br_if $copy (local.get $n))))
  (func $negErrno (param $value i32) (result i32)
    (if (result i32) (i32.lt_s (local.get $value) (i32.const 0))
      (then (i32.sub (i32.const 0) (local.get $value)))
      (else (i32.const 0))))
  (func $begin (param $errno i32)
    (i32.store (global.get $out) (local.get $errno))
    (global.set $lenAt (i32.add (global.get $out) (i32.const 4)))
    (global.set $out (i32.add (global.get $out) (i32.const 8))))
  (func $end
    (i32.store (global.get $lenAt)
      (i32.sub (global.get $out) (i32.add (global.get $lenAt) (i32.const 4)))))
  (func $putBytes (param $at i32) (param $len i32)
    (memory.copy (global.get $out) (local.get $at) (local.get $len))
    (global.set $out (i32.add (global.get $out) (local.get $len))))
  (func $putU32 (param $value i32)
    (i32.store (global.get $out) (local.get $value))
    (global.set $out (i32.add (global.get $out) (i32.const 4))))

  (func (export "_start")
    (local $e i32) (local $v i32) (local $saved i32) (local $at i32)
    ${body}
    (local.set $at (i32.const ${OUT}))
    (block $done
      (loop $flush
        (br_if $done (i32.ge_u (local.get $at) (global.get $out)))
        (i32.store (i32.const ${IOV}) (local.get $at))
        (i32.store (i32.const ${IOV + 4}) (i32.sub (global.get $out) (local.get $at)))
        (br_if $done (call $fdWrite (i32.const 1) (i32.const ${IOV}) (i32.const 1) (i32.const ${RESULT})))
        (local.set $at (i32.add (local.get $at) (i32.load (i32.const ${RESULT}))))
        (br $flush))))
)`
  const module = (await wabt()).parseWat("fd-links-probe.wat", wat)
  try {
    return new Uint8Array(module.toBinary({}).buffer)
  } finally {
    module.destroy()
  }
}

/** Split the probe's stdout into one record per step. */
function decodeProbe(bytes: Uint8Array): ProbeRecord[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const records: ProbeRecord[] = []
  for (let at = 0; at < bytes.byteLength;) {
    const errno = view.getUint32(at, true)
    const length = view.getUint32(at + 4, true)
    records.push({ errno, payload: bytes.slice(at + 8, at + 8 + length) })
    at += 8 + length
  }
  return records
}

/** The identity fields of an extended filestat payload. */
export function probeStat(payload: Uint8Array): ProbeStat {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  return {
    dev: view.getBigUint64(0, true),
    ino: view.getBigUint64(8, true),
    filetype: view.getUint8(16),
    mode: view.getUint32(68, true),
    rdev: view.getBigUint64(88, true),
  }
}

/** A probe step with the label a test reads its record by. */
export type LabelledStep = readonly [string, ProbeStep]

const PROBE_PROGRAM = "/usr/bin/fd-links-probe"
const PROBE_DEADLINE_MS = 30_000
const PROBE_STDOUT_BYTES = 1024 * 1024

/**
 * Run `steps` in a fresh runtime, after `prepare` sets it up, and return each step's record by its
 * label. The probe must exit 0 with one record per step.
 */
export async function runFdLinksProbe(
  steps: readonly LabelledStep[],
  prepare: (runtime: Runtime) => Promise<void> = async () => undefined,
): Promise<Map<string, ProbeRecord>> {
  const runtime = createRuntime()
  try {
    await prepare(runtime)
    const wasm = await buildFdLinksProbe(steps.map(([, step]) => step))
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "fd-links-probe",
        programs: [{ path: PROBE_PROGRAM, source: async () => wasm }],
      }),
    ])
    const result = await runtime.run(PROBE_PROGRAM, [], {
      deadlineMs: PROBE_DEADLINE_MS,
      stdout: { limitBytes: PROBE_STDOUT_BYTES },
    })
    expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 })
    const records = decodeProbe(result.stdout.bytes)
    expect(records).toHaveLength(steps.length)
    return new Map(steps.map(([label], index) => [label, records[index]!]))
  } finally {
    await runtime.dispose()
  }
}

/** The payload of the step `label`, which must have succeeded. */
export function probeOk(records: ReadonlyMap<string, ProbeRecord>, label: string): Uint8Array {
  const record = records.get(label)
  if (!record) throw new Error(`no record ${label}`)
  if (record.errno !== 0) throw new Error(`${label} failed with errno ${record.errno}`)
  return record.payload
}

/** The errno of the step `label`. */
export function probeErrno(records: ReadonlyMap<string, ProbeRecord>, label: string): number {
  const record = records.get(label)
  if (!record) throw new Error(`no record ${label}`)
  return record.errno
}
