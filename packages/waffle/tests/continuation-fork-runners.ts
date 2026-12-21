import wabt from "wabt"
import { EAGAIN } from "../core/control/errno.js"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { sha256Hex } from "../interrupt/admitted-store.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { type PreparedReceipt, WAFFLIFY_REVISION } from "../interrupt/prepared.js"
import { MapPolicy, MapProfile } from "../interrupt/rewind-map.js"
import { WasmForkImport, WasmImportModule, WasmSection } from "../memory/wasm-format.js"
import { uleb } from "./fixtures/n1-wasm-programs.js"

/**
 * Hand-written runners for the continuation ABI. A receipt pins even a malformed command, so each
 * one reaches the real Worker protocol. The pass's mode, arena and rewind live in guest globals.
 * Only the parent sets `$parent`; a restored child is a fresh instance and keeps zero.
 */
export const RunnerProbe = {
  CONTROL: "runner/control",
  UNRESERVED: "runner/unreserved-capture",
  PREMATURE: "runner/premature-resume",
  DUPLICATE: "runner/duplicate-resume",
  SECOND_RESERVE: "runner/second-reserve",
  INTERVENING: "runner/intervening-write",
  STAGED_RETURN: "runner/staged-return",
  CAPTURE_TRAP: "runner/capture-trap",
  CLOSED_WRITE: "runner/closed-write",
  CLOSED_SIGNAL: "runner/closed-signal",
  CLOSED_RESERVE: "runner/closed-reserve",
  CHILD_TRAP: "runner/child-trap",
  LOST_REWIND: "runner/lost-rewind",
  MIXED: "runner/mixed-fork-apis",
  /** Serves one owner request per stdin byte, then exits normally at end of input. */
  OWNER_REQUESTS: "runner/owner-requests",
} as const
export type RunnerProbe = (typeof RunnerProbe)[keyof typeof RunnerProbe]

/** A raw module that imports both fork interfaces, transformed at load. */
export const MIXED_RAW = "mixed-fork-apis"

/** Guest exit codes for a parent that saw the wrong `fork_resume` result, or an owner request
 * runner whose read, disposition request or readback failed. */
const RunnerExit = {
  RESERVE: 90,
  PID: 91,
  ERRNO: 92,
  READ: 93,
  DISPOSITION: 94,
  QUERY: 95,
} as const

/**
 * The owner request byte each `OWNER_REQUESTS` input names: the SIGUSR1 disposition the process
 * owner must set. The runner echoes the byte once the owner set it and the shared signal state
 * reads it back, so each echo is a fresh answer.
 */
export const OwnerRequest = { DEFAULT: "0", IGNORE: "1" } as const
export type OwnerRequest = (typeof OwnerRequest)[keyof typeof OwnerRequest]

const ARENA = 1024
const SIGUSR1 = 10
const { modes, header, chunk, record, static_arena: region } = abi
const firstChunk = ARENA + header.bytes
const capacity = region.bytes - header.bytes

function words(values: readonly number[]) {
  const bytes = new Uint8Array(values.length * Uint32Array.BYTES_PER_ELEMENT)
  const view = new DataView(bytes.buffer)
  for (const [index, value] of values.entries())
    view.setUint32(index * Uint32Array.BYTES_PER_ELEMENT, value, true)
  return Array.from(bytes, (byte) => `\\${byte.toString(16).padStart(2, "0")}`).join("")
}

// One valid header and first chunk, with an empty globals-image trailer at the top of the chunk.
const arenaData = `
  (data (i32.const ${ARENA}) "${words([
    abi.arena_magic,
    abi.abi_revision,
    1,
    firstChunk,
    capacity,
    firstChunk + chunk.bytes + record.trailer_bytes,
    firstChunk,
    0,
  ])}")
  (data (i32.const ${firstChunk}) "${words([0, 0, capacity, 0, 0, record.globals_image_marker])}")
  (data (i32.const 16) "${words([32, 1])}")
  (data (i32.const 32) "X")`

const reserve = `(if (i32.ne (call $reserve) (i32.const 0)) (then (call $exit (i32.const ${RunnerExit.RESERVE}))))`
const defer = `(drop (call $signal (i32.const 0) (i32.const ${RuntimeSignalMode.CRITICAL_ENTER})))`
const capture = `${reserve} ${defer}
  (global.set $parent (i32.const 1))
  (global.set $mode (i32.const ${modes.CAPTURED}))`
const write = "(drop (call $write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 64)))"
const resume = "(drop (call $resume))"
const expectPid = `(if (i32.le_s (call $resume) (i32.const 0)) (then (call $exit (i32.const ${RunnerExit.PID}))))`
const expectAgain = `(if (i32.ne (call $resume) (i32.const ${-EAGAIN})) (then (call $exit (i32.const ${RunnerExit.ERRNO}))))`
const caught = (call: string) => `(try (do ${call}) (catch_all)) ${resume}`

// One-byte iovec at 48 for both stdin and stdout; read count at 56, write count at 60.
const IOVEC = 48
const BYTE = 64
const requested = `(i32.sub (i32.load8_u (i32.const ${BYTE})) (i32.const ${OwnerRequest.DEFAULT.charCodeAt(0)}))`
const failWith = (code: number) => `(then (call $exit (i32.const ${code})))`
const serveOwnerRequests = `
  (i32.store (i32.const ${IOVEC}) (i32.const ${BYTE}))
  (i32.store (i32.const ${IOVEC + 4}) (i32.const 1))
  (block $done
    (loop $next
      (if (call $read (i32.const 0) (i32.const ${IOVEC}) (i32.const 1) (i32.const 56)) ${failWith(RunnerExit.READ)})
      (br_if $done (i32.eqz (i32.load (i32.const 56))))
      (if (call $signal (i32.const ${SIGUSR1}) ${requested}) ${failWith(RunnerExit.DISPOSITION)})
      (if (i32.ne (call $signal (i32.const ${SIGUSR1}) (i32.const ${RuntimeSignalMode.QUERY})) ${requested})
        ${failWith(RunnerExit.QUERY)})
      (drop (call $write (i32.const 1) (i32.const ${IOVEC}) (i32.const 1) (i32.const 60)))
      (br $next)))`

interface Runner {
  readonly first: string
  readonly parent?: string
  readonly child?: string
  readonly extra?: string
}

const runners: Readonly<Record<RunnerProbe, Runner>> = {
  [RunnerProbe.CONTROL]: { first: capture, parent: expectPid, child: resume },
  [RunnerProbe.UNRESERVED]: { first: `(global.set $mode (i32.const ${modes.CAPTURED}))` },
  [RunnerProbe.PREMATURE]: { first: resume },
  [RunnerProbe.DUPLICATE]: { first: capture, parent: `${expectPid} ${resume}`, child: resume },
  [RunnerProbe.SECOND_RESERVE]: { first: `${reserve} ${reserve}` },
  [RunnerProbe.INTERVENING]: { first: `${reserve} ${write}` },
  [RunnerProbe.STAGED_RETURN]: { first: `${reserve} ${defer}` },
  [RunnerProbe.CAPTURE_TRAP]: { first: `${reserve} ${defer} unreachable` },
  [RunnerProbe.CLOSED_WRITE]: { first: capture, parent: expectAgain, child: caught(write) },
  [RunnerProbe.CLOSED_SIGNAL]: {
    first: capture,
    parent: expectAgain,
    child: caught(`(drop (call $raise (i32.const ${SIGUSR1})))`),
  },
  [RunnerProbe.CLOSED_RESERVE]: {
    first: capture,
    parent: expectAgain,
    child: caught("(drop (call $reserve))"),
  },
  [RunnerProbe.CHILD_TRAP]: { first: capture, parent: expectAgain, child: "unreachable" },
  [RunnerProbe.LOST_REWIND]: { first: capture, parent: expectAgain, child: "" },
  [RunnerProbe.MIXED]: {
    first: capture,
    parent: expectPid,
    child: resume,
    extra: `(import "${WasmImportModule.RuntimeProc}" "${WasmForkImport.Begin}" (func (result i32)))`,
  },
  [RunnerProbe.OWNER_REQUESTS]: {
    first: serveOwnerRequests,
    extra: `(import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))`,
  },
}

// Untransformed input with both fork interfaces. Its continuation imports never reach the pass.
const mixedRaw = `(module
  (import "${WasmImportModule.RuntimeProc}" "${WasmForkImport.Begin}" (func $begin (result i32)))
  (import "${WasmImportModule.RuntimeProc}" "${WasmForkImport.Reserve}" (func $reserve (result i32)))
  (import "${WasmImportModule.RuntimeProc}" "${WasmForkImport.Resume}" (func $resume (result i32)))
  (memory (export "memory") 1)
  (func (export "${abi.exports.root}")
    (drop (call $reserve))
    (drop (call $resume))
    (drop (call $begin))))`

const RUNNER_DEFINED_FUNCS = 4
const RUNNER_BASE_IMPORTS = 7

function runnerWat({ first, parent = "", child = "", extra = "" }: Runner) {
  const proc = WasmImportModule.RuntimeProc
  const { exports } = abi
  const importedFuncs = RUNNER_BASE_IMPORTS + (extra ? 1 : 0)
  const totalFuncs = importedFuncs + RUNNER_DEFINED_FUNCS
  return `(module
  (import "${proc}" "__waffle_fatal" (func (result i32)))
  (import "${proc}" "${WasmForkImport.Reserve}" (func $reserve (result i32)))
  (import "${proc}" "${WasmForkImport.Resume}" (func $resume (result i32)))
  (import "${proc}" "signal" (func $signal (param i32 i32) (result i32)))
  ${extra}
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (import "wasi_snapshot_preview1" "proc_raise" (func $raise (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (table (export "${exports.copies_table}") 0 0 funcref)
  (table (export "${exports.funcs_table}") ${totalFuncs} ${totalFuncs} funcref)
  (memory (export "memory") 2)
  ${arenaData}
  (global $mode (mut i32) (i32.const ${modes.NORMAL}))
  (global $top (mut i32) (i32.const ${firstChunk + chunk.bytes + record.trailer_bytes}))
  (global $chunk (mut i32) (i32.const ${firstChunk}))
  (global $limit (mut i32) (i32.const ${firstChunk + capacity}))
  (global $started (mut i32) (i32.const 1))
  (global $arena (mut i32) (i32.const ${ARENA}))
  (global (export "${exports.abi_global}") i32 (i32.const ${abi.abi_revision}))
  (global $countdown (mut i32) (i32.const 1))
  (global $parent (mut i32) (i32.const 0))
  (func (export "${exports.state}") (result i32) (global.get $mode))
  (func (export "${exports.arena}") (result i32) (global.get $arena))
  (func (export "${exports.rewind}") (param i32)
    (if (i32.ne (local.get 0) (i32.const ${ARENA})) (then unreachable))
    (global.set $mode (i32.const ${modes.REWIND})))
  (func (export "${exports.root}")
    (if (i32.eq (global.get $mode) (i32.const ${modes.REWIND}))
      (then
        (global.set $mode (i32.const ${modes.NORMAL}))
        (if (global.get $parent) (then ${parent}) (else ${child}))
        (return)))
    ${first}))`
}

function appendMinimalRewindMap(
  wasm: Uint8Array<ArrayBuffer>,
  importedFuncs: number,
  totalFuncs: number,
): Uint8Array<ArrayBuffer> {
  const payload: number[] = []
  const push = (...values: number[]) => payload.push(...values)
  push(...uleb(abi.abi_revision))
  push(MapProfile.Ordinary, MapPolicy.Countdown)
  push(...uleb(1))
  push(...uleb(totalFuncs), ...uleb(importedFuncs))
  // holeFlags: FATAL at index 0
  push(1, ...uleb(0))
  // Match the distinct pass globals in runnerWat, excluding the runner-only $parent.
  push(0, 1, 2, 3, 4, 5, 6, 1, 7)
  // globalsPayloadBytes = 0, savedGlobals = 0
  push(0, 0)
  // 5 empty numeric global accessor groups (getCount = 0, setCount = 0)
  push(0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
  // leaf, root_wrapper, rewind, grow, pop_chunk
  push(
    ...uleb(importedFuncs),
    ...uleb(importedFuncs + 3),
    ...uleb(importedFuncs + 2),
    ...uleb(importedFuncs),
    ...uleb(importedFuncs),
  )
  // optFlags = 0, copiesTable = 0, funcsTable = 1, guestTables = 0, tagCount = 0, layouts = 0, closures = 0
  push(0, 0, 1, 0, 0, 0, 0)
  const nameBytes = Array.from(new TextEncoder().encode(abi.companion.rewind_map_section))
  const sectionBody = uleb(nameBytes.length).concat(nameBytes, payload)
  const section = ([WasmSection.Custom] as number[]).concat(uleb(sectionBody.length), sectionBody)
  const combined = new Uint8Array(wasm.byteLength + section.length)
  combined.set(wasm, 0)
  combined.set(section, wasm.byteLength)
  return combined
}

async function compile(name: string, wat: string) {
  const compiler = await wabt()
  const parsed = compiler.parseWat(name, wat, { exceptions: true })
  try {
    return new Uint8Array(parsed.toBinary({ log: false }).buffer.slice(0))
  } finally {
    parsed.destroy()
  }
}

/** The receipt binds these exact bytes as both input and output, with no transformed functions. */
async function selfReceipt(bytes: Uint8Array<ArrayBuffer>): Promise<PreparedReceipt> {
  const identity = { bytes: bytes.byteLength, sha256: await sha256Hex(bytes) }
  return {
    revision: WAFFLIFY_REVISION,
    source: identity,
    output: identity,
    profile: InterruptProfile.Ordinary,
    fork: abi.fork_profile,
    functions: [],
  }
}

export async function buildRunnerProbes() {
  const prepared: Record<string, { bytes: Uint8Array<ArrayBuffer>; receipt: PreparedReceipt }> = {}
  for (const [name, runner] of Object.entries(runners)) {
    const importedFuncs = RUNNER_BASE_IMPORTS + (runner.extra ? 1 : 0)
    const rawBytes = await compile(`${name}.wat`, runnerWat(runner))
    const bytes = appendMinimalRewindMap(
      rawBytes,
      importedFuncs,
      importedFuncs + RUNNER_DEFINED_FUNCS,
    )
    prepared[name] = { bytes, receipt: await selfReceipt(bytes) }
  }
  return { prepared, raw: { [MIXED_RAW]: await compile(`${MIXED_RAW}.wat`, mixedRaw) } }
}
