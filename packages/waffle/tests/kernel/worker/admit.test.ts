/** A program that nobody vouches for may import all that the kernel has. One that couldn't work is refused before it starts. */
import { expect, test } from "bun:test"
import { SHAPES } from "../../../kernel/lane/shapes.ts"
import { admit } from "../../../kernel/worker/admission/admit.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { WASM_FATAL_IMPORT } from "../../../memory/wasm-format.ts"
import { build, type Func, I64, type Import, type Shape } from "./module.ts"

const WITHOUT_RESULT = "wasi_snapshot_preview1.proc_exit"
const main: Func = { code: [], export: "_start" }
const EXIT: Import = {
  module: "wasi_snapshot_preview1",
  name: "proc_exit",
  params: [I32],
  results: [],
}
/** Only what the kernel adds to a program imports this one. */
const CHECKPOINT = `runtime_proc.${WASM_FATAL_IMPORT}`
const theirs = Array.from(SHAPES).filter(([key]) => key !== CHECKPOINT)
const all = theirs.map(([key, { wide }]): Import => {
  const [module, name] = key.split(".") as [string, string]
  const params = wide.map((isWide) => (isWide ? I64 : I32))
  return { module, name, params, results: key === WITHOUT_RESULT ? [] : [I32] }
})
const checkpoint: Import = {
  module: "runtime_proc",
  name: WASM_FATAL_IMPORT,
  params: [],
  results: [I32],
}
const admitting = (shape: Partial<Shape>) => (): unknown =>
  admit(build({ functions: [main], ...shape }))

test("every import of the kernel, with its type", () => {
  expect(all.length).toBeGreaterThan(100)
  expect(admitting({ imports: all })).not.toThrow()
})
test.each<[string, Partial<Shape>]>([
  ["the import of its checkpoints", { imports: [checkpoint] }],
  ["an import of no kernel", { imports: [{ ...EXIT, name: "nothing" }] }],
  ["an import with another argument", { imports: [{ ...EXIT, params: [I64] }] }],
  ["an import with another result", { imports: [{ ...EXIT, results: [I32] }] }],
  ["no `_start`", { functions: [{ ...main, export: "begin" }] }],
  ["an argument for `_start`", { functions: [{ ...main, params: [I32] }] }],
  ["a memory that nobody can find", { memoryExport: "mine" }],
])("%s", (_, shape) => {
  expect(admitting(shape)).toThrow(WebAssembly.CompileError)
})
