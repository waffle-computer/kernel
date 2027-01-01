// A guest whose functions fit in one body only until the interrupt pass adds its checkpoints.
import {
  WASM_BLOCK_VOID,
  WASM_FUNC_TYPE,
  WasmImportKind,
  WasmOp,
  WasmSection,
} from "./wasm-format.ts"
import {
  functionNameMap,
  header,
  nameSection,
  section,
  text,
  u32,
  vector,
} from "./program-symbols-fixture.ts"

const STORES = 10_200
const STORES_PER_LOOP = 25
/** Where the stores start, so that every offset takes the same number of bytes. */
const FIRST_OFFSET = 16_384
const ALIGN_LOG2 = 2

/** `(i32.store offset=N (i32.const 0) (i32.const V))`: three IR nodes, no two of them alike. */
function store(index: number): number[] {
  const offset = u32(FIRST_OFFSET + index * 4)
  const value = [WasmOp.I32Const, index & 63]
  return [WasmOp.I32Const, 0].concat(value, [WasmOp.StoreFirst, ALIGN_LOG2], offset)
}

/** Loop while the word at `index` is not zero. Preparation adds a checkpoint to every loop. */
function wait(index: number): number[] {
  const offset = u32(FIRST_OFFSET + index * 4)
  const load = [WasmOp.I32Const, 0, WasmOp.LoadFirst, ALIGN_LOG2].concat(offset)
  return [WasmOp.Loop, WASM_BLOCK_VOID].concat(load, [WasmOp.BrIf, 0, WasmOp.End])
}

function functionBody(code: readonly number[]): number[] {
  const body = [0].concat(code, [WasmOp.End])
  return u32(body.length).concat(body)
}

function largeBody(first: number, stores: number): number[] {
  const indices = Array.from({ length: stores }, (_, index) => first + index)
  return functionBody(
    indices.flatMap((index) =>
      index % STORES_PER_LOOP === 0 ? store(index).concat(wait(index)) : store(index),
    ),
  )
}

/** `_start` is the only caller of `parts` functions, which have about 96,000 bytes together. */
export function singleCallerFixture(parts = 2): Uint8Array {
  const indices = Array.from({ length: parts }, (_, index) => index)
  const stores = STORES / parts
  const start = functionBody(indices.flatMap((index) => [WasmOp.Call, index + 1]))
  const names = ["_start"].concat(indices.map((index) => `part${index}`))
  return Uint8Array.from(
    header.concat(
      section(WasmSection.Type, vector([[WASM_FUNC_TYPE, 0, 0]])),
      section(WasmSection.Function, vector(names.map(() => [0]))),
      section(WasmSection.Memory, [1, 1, 1].concat(u32(4096))),
      section(WasmSection.Export, vector([text("_start").concat([WasmImportKind.Function, 0])])),
      section(
        WasmSection.Code,
        vector([start].concat(indices.map((index) => largeBody(index * stores, stores)))),
      ),
      nameSection([[1, functionNameMap(names.map((name, index) => [index, name]))]]),
    ),
  )
}
