/** What a page loads before anything runs. */
import { basename } from "node:path"
import { fileURLToPath } from "node:url"
import type { BunPlugin } from "bun"
import { expect, test } from "bun:test"

const PACKAGE = fileURLToPath(new URL("../../../", import.meta.url))
const START = `${PACKAGE}kernel/page/api/start.ts`
/** Of each a method that nobody else has: the kernel, its files, and what the page does with both. */
const HEAVY = ["missingWorkers(starting) {", "static format(", "endResting() {", "async condemn("]
const AT_ONCE = "import-statement"

const receipts: BunPlugin = {
  name: "prepared receipt",
  setup(build) {
    const path = `${PACKAGE}interrupt/prepared.ts`
    build.onResolve({ filter: /^#prepared-receipt$/ }, () => ({ path }))
  },
}
/** The code that has to be there before the first line of `entry` runs, and the code of all other files. */
async function codeOf(entry: string): Promise<{ atOnce: string; later: string }> {
  const { outputs } = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    splitting: true,
    plugins: [receipts],
  })
  const code = new Map<string, string>()
  for (const output of outputs) code.set(basename(output.path), await output.text())
  const files = new Set(
    outputs.filter(({ kind }) => kind === "entry-point").map(({ path }) => basename(path)),
  )
  const scanner = new Bun.Transpiler({ loader: "js" })
  for (const file of files)
    for (const { path, kind } of scanner.scanImports(code.get(file)!))
      if (kind === AT_ONCE) files.add(basename(path))
  const textOf = (isAtOnce: boolean): string =>
    Array.from(code, ([file, text]) => (files.has(file) === isAtOnce ? text : "")).join("\n")
  return { atOnce: textOf(true), later: textOf(false) }
}

test("a page that has a runtime loads the kernel only when something needs it", async () => {
  const { atOnce, later } = await codeOf(START)
  expect(atOnce).toContain("function createRuntime(")
  expect(HEAVY.filter((text) => !later.includes(text))).toEqual([])
  expect(HEAVY.filter((text) => atOnce.includes(text))).toEqual([])
})
