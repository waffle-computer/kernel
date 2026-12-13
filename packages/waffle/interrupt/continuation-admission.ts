import { inspectStaticCommand, moduleMemoryDeclarations } from "../memory/declarations.js"
import {
  WasmOp,
  WasmValType,
  WasmMutability,
  WASM_F32_BYTES,
  WASM_F64_BYTES,
  WASM_V128_BYTES,
} from "../memory/wasm-format.js"
import { ExecutableFormatError } from "../proc/start-failure.js"
import { ContinuationAbi as abi } from "./continuation-abi.js"

type Globals = NonNullable<
  ReturnType<NonNullable<ReturnType<typeof inspectStaticCommand>>["global"]>
>

// The loader has already compiled the bytes. Skip the immediate of a validated numeric
// initializer without mistaking a byte of its payload for an end opcode.
function skipImmediate(reader: Globals["body"], op: number): void {
  switch (op) {
    case WasmOp.I32Const:
    case WasmOp.I64Const:
    case WasmOp.GlobalGet:
    case WasmOp.RefNull:
    case WasmOp.RefFunc:
      while (reader.byte() >= 128) {
        /* signed or unsigned LEB */
      }
      return
    case WasmOp.F32Const:
      reader.take(WASM_F32_BYTES)
      return
    case WasmOp.F64Const:
      reader.take(WASM_F64_BYTES)
      return
    case WasmOp.PrefixSimd:
      reader.u32()
      reader.take(WASM_V128_BYTES)
      return
    default:
      if (op >= WasmOp.NumericFirst && op <= WasmOp.NumericLast) return
      throw new ExecutableFormatError("unsupported continuation global initializer")
  }
}

function validRevision(global: Globals | undefined): boolean {
  if (!global) return false
  const { index, body } = global
  if (body.u32() <= index) return false
  for (let i = 0; i < index; i++) {
    body.byte()
    body.byte()
    for (let op = body.byte(); op !== WasmOp.End; op = body.byte()) skipImmediate(body, op)
  }
  return (
    body.byte() === WasmValType.I32 &&
    body.byte() === WasmMutability.Const &&
    body.byte() === WasmOp.I32Const &&
    body.u32() === abi.abi_revision &&
    body.byte() === WasmOp.End
  )
}

export function validateContinuation(module: WebAssembly.Module, bytes: Uint8Array): void {
  const memory = moduleMemoryDeclarations(module)
  const command = inspectStaticCommand(bytes)
  const { state, arena, rewind, abi_global } = abi.exports
  const i32 = [WasmValType.I32]
  if (
    !command ||
    memory?.length !== 1 ||
    memory[0]?.kind !== "private" ||
    !command.matches(state, [], i32) ||
    !command.matches(arena, [], i32) ||
    !command.matches(rewind, i32, []) ||
    !validRevision(command.global(abi_global))
  )
    throw new ExecutableFormatError("invalid continuation command or ABI revision")
}
