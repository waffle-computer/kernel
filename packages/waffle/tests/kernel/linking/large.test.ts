/** V8 takes far fewer arguments in one call than there may be parts in a file, so this runs in Node. */
import { expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "../../subprocess-caps.ts"
import { compiled, coreText, library, libraryText, many } from "./texts.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const MANY = 90_000
const JOIN = `
  import { readFileSync } from "node:fs"
  const [merge, core, library] = process.argv.slice(1)
  const { mergeLinked } = await import(merge)
  const joined = await mergeLinked({
    core: { id: "core", source: readFileSync(core), initializeMemory: [], initialize: [] },
    libraries: [{ id: "library", source: readFileSync(library), initializeMemory: ["construct"], initialize: [] }],
    reserve: "reserve",
  })
  console.log(WebAssembly.Module.exports(await WebAssembly.compile(joined)).length)`

test("a core with very many exports and a library with very many globals and data are joined in V8", async () => {
  const folder = mkdtempSync(join(tmpdir(), "waffle-large-parts-"))
  const [core, side] = [join(folder, "core.wasm"), join(folder, "library.wasm")]
  try {
    const exported = many(MANY, (index) => `(export "e${index}" (func $a))`)
    const inside = many(MANY, () => '(global i32 (i32.const 1)) (data "x")')
    await Bun.write(core, await compiled(coreText(exported)))
    await Bun.write(side, await library(libraryText("", inside), { memory: MANY }))
    const entry = join(import.meta.dir, "../../../kernel/linking/merge.ts")
    const built = await Bun.build({ entrypoints: [entry], outdir: folder, target: "node" })
    const merge = built.outputs[0]!.path
    const args = ["--input-type=module", "--eval", JOIN, merge, core, side]
    const said = execFileSync("node", args, { encoding: "utf8", timeout: CHILD_LIMIT_MS })
    expect(Number(said)).toBeGreaterThan(MANY)
  } finally {
    rmSync(folder, { recursive: true })
  }
})
