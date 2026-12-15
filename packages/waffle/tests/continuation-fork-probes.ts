import assert from "node:assert/strict"
import { WasmOp, WasmValType } from "../memory/wasm-format.js"
import { ENOSYS } from "../core/control/errno.js"
import { ContinuationAbi } from "../interrupt/continuation-abi.js"
import { compileWat } from "./fixtures/preview1-runtime.js"

const { imports, exports: runner, abi_revision } = ContinuationAbi
const calls = `
  (import "${imports.host_module}" "${imports.fork_reserve}" (func $reserve (result i32)))
  (import "${imports.host_module}" "${imports.fork_resume}" (func $resume (result i32)))`
const lookalike = `
  (global (export "${runner.abi_global}") i32 (i32.const ${abi_revision}))
  (func (export "${runner.state}") (result i32) i32.const 0)
  (func (export "${runner.arena}") (result i32) i32.const 0)
  (func (export "${runner.rewind}") (param i32))`
const refused = `
  (if (i32.ne (call $reserve) (i32.const ${-ENOSYS})) (then unreachable))
  (if (i32.ne (call $resume) (i32.const ${-ENOSYS})) (then unreachable))`

function probe(declarations = "", body = "") {
  return compileWat(
    "fork-probe.wat",
    `(module
    ${declarations}
    (memory (export "memory") 1)
    (func (export "${runner.root}") ${body}))`,
  )
}

/** Change just the immutable ABI global initializer in the stripped, prepared command. */
function wrongAbi(bytes: Uint8Array) {
  const revision = ContinuationAbi.abi_revision
  const initializer = Uint8Array.of(WasmValType.I32, 0, WasmOp.I32Const, revision, WasmOp.End)
  const changed = Buffer.from(bytes)
  const offset = changed.indexOf(initializer)
  assert.ok(
    offset >= 0 && offset === changed.lastIndexOf(initializer),
    "expected one ABI initializer",
  )
  changed[offset + initializer.length - 2] = revision + 1
  return changed
}

export function ordinaryStart() {
  return probe(
    `(global $started (mut i32) (i32.const 0))
     (func $init (global.set $started (i32.const 1)))
     (start $init)`,
    "(if (i32.eqz (global.get $started)) (then unreachable))",
  )
}

/** Rebind a prepared function import without changing its type or function index. */
export function residualIntrinsic(prepared: Uint8Array) {
  const changed = Buffer.from(prepared)
  const offset = changed.indexOf("\x0cruntime_proc\x0bfork_resume")
  assert.ok(offset >= 0)
  changed.write("\x08wafflify\x0fresidual_import", offset)
  assert.ok(WebAssembly.validate(changed))
  return changed
}

function missingRewind(prepared: Uint8Array) {
  const changed = Buffer.from(prepared)
  const offset = changed.indexOf(runner.rewind)
  assert.ok(offset >= 0)
  changed.write("X", offset)
  return changed
}

export async function buildRawProbes(prepared: Uint8Array) {
  return {
    abi: wrongAbi(prepared),
    missingRewind: missingRewind(prepared),
    surviving: residualIntrinsic(prepared),
    baseline: await probe(),
    raw: await probe(calls, refused),
    threaded: await compileWat(
      "threaded-fork.wat",
      `(module
        ${calls}
        (import "wasi" "thread-spawn" (func (param i32) (result i32)))
        (import "env" "memory" (memory 2 512 shared))
        (func (export "wasi_thread_start") (param i32 i32))
        (func (export "${runner.root}") ${refused}))`,
    ),
    lookalike: await probe(calls + lookalike, refused),
    badSignature: await probe(
      `(import "${imports.host_module}" "${imports.fork_reserve}" (func (param i32) (result i32)))`,
    ),
    residual: await probe(
      `(import "${imports.intrinsic_module}" "${imports.suspend}" (func (param i32 i32) (result i32)))`,
    ),
  }
}
