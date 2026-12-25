import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { dirname, join, relative } from "node:path"

const ROOT = join(import.meta.dir, "../../../..")
const WORKFLOW = join(ROOT, ".github/workflows/ci.yml")
/** Where the simulator and everything that it runs begins. */
const OWN = ["packages/waffle/tests/sim/**/*.ts", "tools/waffle-sim/**/*.ts"]

/** The files that make CI run the simulator. */
async function filter(): Promise<readonly Bun.Glob[]> {
  const { jobs } = Bun.YAML.parse(await Bun.file(WORKFLOW).text()) as {
    readonly jobs: {
      readonly artifacts: {
        readonly steps: readonly { readonly id?: string; readonly with?: { filters: string } }[]
      }
    }
  }
  const paths = jobs.artifacts.steps.find(({ id }) => id === "paths")!
  const { simulator } = Bun.YAML.parse(paths.with!.filters) as {
    readonly simulator: readonly string[]
  }
  return simulator.map((pattern) => new Bun.Glob(pattern))
}

/** Some files import `x.js` and mean the `x.ts` beside them. */
function sourceOf(path: string): string {
  const source = path.replace(/\.js$/, ".ts")
  return existsSync(join(ROOT, source)) ? source : path
}
const transpiler = new Bun.Transpiler({ loader: "ts" })
async function importedBy(file: string): Promise<readonly string[]> {
  if (!file.endsWith(".ts")) return []
  const imports = transpiler.scanImports(await Bun.file(join(ROOT, file)).text())
  return imports
    .filter(({ path }) => path.startsWith("."))
    .map(({ path }) => sourceOf(relative(ROOT, join(ROOT, dirname(file), path))))
}

test("CI runs the simulator when any file changes that it is built from", async () => {
  const files = new Set(
    OWN.flatMap((pattern) => Array.from(new Bun.Glob(pattern).scanSync(ROOT))).filter(
      (file) => !file.includes("node_modules"),
    ),
  )
  // A set also goes through what is added meanwhile.
  for (const file of files) for (const other of await importedBy(file)) files.add(other)
  const patterns = await filter()
  const missed = Array.from(files).filter((file) => !patterns.some((glob) => glob.match(file)))
  expect(missed).toEqual([])
  expect(files.size).toBeGreaterThan(100)
})
