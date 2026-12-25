/** A program that nobody vouches for may import all that the kernel has. One that couldn't work is refused before it starts. */
import { expect, test } from "bun:test"
import { join } from "node:path"
import { inspectDefaultLauncherAbi } from "../../../core/preview1-abi.ts"
import { InterruptProfile } from "../../../core/interrupt-profile.ts"
import { SHAPES } from "../../../kernel/lane/shapes.ts"
import { admit } from "../../../kernel/worker/admission/admit.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { admitted } from "../../../kernel/worker/admission/admitted.ts"
import { WASM_FATAL_IMPORT, WasmWaitImport } from "../../../memory/wasm-format.ts"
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
  admit(build({ functions: [main], ...shape }), { profile: InterruptProfile.Ordinary })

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

const DOCUMENT = join(import.meta.dir, "../../../../../docs/host-abi.md")
/** A line of the import index: a module, and all its imports or those that aren't built yet. */
const LISTED = /^- (?:Not built yet in )?`(runtime_\w+)`: (`.*)$/gm
/** Only what the kernel adds to a program imports these. */
const ADDED: readonly string[] = [WASM_FATAL_IMPORT, ...Object.values(WasmWaitImport)]
test("every import that the documentation lists is known", async () => {
  const text = await Bun.file(DOCUMENT).text()
  const listed = Array.from(text.matchAll(LISTED)).flatMap(([, module, names]) =>
    Array.from(names!.matchAll(/`(\w+)`/g), ([, name]) => ({ module: module!, name: name! })),
  )
  expect(new Set(listed.map(({ module }) => module))).toContain("runtime_shm")
  const unknown = listed
    .filter(({ name }) => !ADDED.includes(name))
    // No import has this type, so each that is known is refused for that.
    .map((one) => ({ ...one, params: [], results: [I64] }))
    .map((one) =>
      inspectDefaultLauncherAbi(build({ imports: [one], functions: [main] }), { rewritten: false }),
    )
    .map((abi) => (abi.valid ? "valid" : abi.reason))
    .filter((reason) => !reason.startsWith("invalid import signature"))
  expect(unknown).toEqual([])
})

/** A program that there is no memory to look at. */
class Unread extends Uint8Array<ArrayBuffer> {
  constructor(
    source: Uint8Array<ArrayBuffer>,
    private readonly error: unknown,
  ) {
    super(source.slice().buffer)
  }
  override subarray(): never {
    throw this.error
  }
}
test.each([
  ["Chromium and Safari", new RangeError("Array buffer allocation failed")],
  ["Firefox", "out of memory"],
])("without memory to look at it, a program isn't called wrong: %s", (_, error) => {
  const source = new Unread(build({ functions: [main], imports: [EXIT] }), error)
  let thrown: unknown
  try {
    admitted(source, admit, false)
  } catch (what) {
    thrown = what
  }
  expect(thrown).toBe(error)
})
