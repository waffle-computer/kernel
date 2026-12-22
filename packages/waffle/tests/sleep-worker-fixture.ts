import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { WasmSleepImport, PREPARE_SLEEP_EXPORT } from "../memory/wasm-format.js"
import {
  CapturedMemoryKind,
  RestoreKind,
  type SleepRestoreSource,
} from "../browser/worker/contracts.js"
import { SLEEP_YIELD_RC, SleepWaitKind } from "../core/control/sleep.js"
import { ContinuationAbi as abi } from "../interrupt/continuation-abi.js"
import { PAGE_BYTES } from "../memory/wasm-pages.js"
import { seedEmptyArenaBuffer } from "./fixtures/continuation-owner.js"
import { compileWat } from "./fixtures/preview1-runtime.js"

export const wait = {
  kind: SleepWaitKind.READ,
  endpointId: 19,
  generation: 1,
  maxBytes: 7,
} as const
export const wake = { sleepId: 25, wakeEpoch: 3 }

export function restoreSource(): SleepRestoreSource {
  const data = new ArrayBuffer(PAGE_BYTES)
  const { firstChunk, top } = seedEmptyArenaBuffer(data)
  const memory = { kind: CapturedMemoryKind.DENSE, data, totalBytes: PAGE_BYTES } as const
  const snapshot = {
    id: 12,
    generation: 1,
    arena: 0,
    top,
    topChunk: firstChunk,
    rooted: true,
    memory,
  }
  return { kind: RestoreKind.SLEEP, wake, wait, snapshot }
}

/** Exercise the actual Wasm host boundaries, with only Wafflify's generated stack replaced. */
export async function sleepModule(
  options: {
    poll?: boolean
    preflight?: number
    rewind?: string
    startup?: string
  } = {},
): Promise<WebAssembly.Module> {
  const { modes, exports, imports, static_arena: arena } = abi
  const initial = new ArrayBuffer(arena.bytes)
  const { top } = seedEmptyArenaBuffer(initial)
  const header = Array.from(
    new Uint8Array(initial, 0, top),
    (byte) => "\\" + byte.toString(16).padStart(2, "0"),
  ).join("")
  const pollImport = options.poll
    ? `(import "runtime_proc" "${WasmSleepImport.PPOLL}" (func $poll (param i32 i32 i32 i32 i32) (result i32)))`
    : ""
  const readCall = "(call $read (i32.const 0) (i32.const 256) (i32.const 1) (i32.const 280))"
  const startup =
    options.startup ??
    `
    (if (i32.eq ${readCall} (i32.const ${SLEEP_YIELD_RC})) (then
      (if (call $reserve (i32.const 0) (i32.const ${arena.bytes}))
        (then (drop ${readCall}))
        (else (global.set $mode (i32.const ${modes.CAPTURED}))))))`
  const bytes = await compileWat(
    "sleep-worker.wat",
    `(module
    ${pollImport}
    (import "runtime_proc" "${WasmSleepImport.READ}" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "runtime_proc" "${WasmSleepImport.RESERVE}" (func $reserve (param i32 i32) (result i32)))
    (import "runtime_proc" "${WasmSleepImport.RESUME}" (func $resume (result i32)))
    (import "runtime_proc" "${imports.fork_resume}" (func $fork (result i32)))
    (import "runtime_proc" "__waffle_fatal" (func $checkpoint (result i32)))
    (memory (export "memory") 1 2)
    (data (i32.const 0) "${header}")
    (data (i32.const 256) "\\00\\02\\00\\00\\07\\00\\00\\00")
    (global $mode (mut i32) (i32.const ${modes.NORMAL}))
    (func (export "${exports.state}") (result i32) global.get $mode)
    (func (export "${exports.arena}") (result i32) i32.const 0)
    (func (export "${PREPARE_SLEEP_EXPORT}") (param i32 i32 i32) (result i32)
      (if (local.get 0) (then unreachable))
      (if (i32.ne (local.get 1) (i32.const ${arena.bytes})) (then unreachable))
      (if (i32.ne (local.get 2) (i32.const 4)) (then unreachable))
      i32.const ${options.preflight ?? 0})
    (func (export "${exports.rewind}") (param i32) (global.set $mode (i32.const ${modes.REWIND})))
    (func (export "${exports.root}")
      (if (i32.eq (global.get $mode) (i32.const ${modes.REWIND})) (then
        (drop (call $checkpoint))
        (global.set $mode (i32.const ${modes.NORMAL}))
        ${options.rewind ?? "(drop (call $resume))"}))
      ${startup}))`,
  )
  return new WebAssembly.Module(bytes)
}

export const SLEEP_ARENA = 1024

/** Runs `start`, reads one line from its terminal, runs `end` and exits with the line's first byte. */
export async function prepareSleepLeaf(
  arena = SLEEP_ARENA,
  { imports = "", start = "", end = "" } = {},
) {
  const args = `(i32.const ${arena}) (i32.const ${abi.static_arena.bytes})`
  // Reading an immutable reference global keeps the rewind copy in the main module, without a companion service.
  const bytes = await compileWat(
    "sleep-leaf.wat",
    `(module
      (import "wafflify" "suspend" (func $suspend (param i32 i32) (result i32)))
      (import "runtime_proc" "sleep_read" (func $read (param i32 i32 i32 i32) (result i32)))
      (import "runtime_proc" "sleep_reserve" (func $reserve (param i32 i32) (result i32)))
      (import "runtime_proc" "sleep_resume" (func $resume (result i32)))
      (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
      ${imports}
      (memory (export "memory") 2 4)
      (global $ref funcref (ref.null func))
      (data (i32.const 256) "\\00\\02\\00\\00\\07\\00\\00\\00")
      (func (export "_start") (local $rc i32)
        (drop (global.get $ref))
        ${start}
        (loop $retry
          (local.set $rc (call $read (i32.const 0) (i32.const 256) (i32.const 1) (i32.const 280)))
          (if (i32.eqz (local.get $rc)) (then
            (if (i32.ne (i32.load (i32.const 280)) (i32.const 2)) (then unreachable))
            ${end}
            (call $exit (i32.load8_u (i32.const 512)))))
          (if (i32.ne (local.get $rc) (i32.const ${SLEEP_YIELD_RC})) (then unreachable))
          (local.set $rc (call $reserve ${args}))
          (br_if $retry (i32.lt_s (local.get $rc) (i32.const 0)))
          (if (local.get $rc) (then unreachable))
          (drop (call $suspend ${args}))
          (if (call $resume) (then unreachable))
          (br $retry))))`,
  )
  const prepare = await loadWafflify()
  return prepare(bytes, InterruptProfile.Ordinary)
}
