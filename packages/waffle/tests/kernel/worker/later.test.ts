/** What a Worker imports only when it is needed. */
import { relative } from "node:path"
import { fileURLToPath } from "node:url"
import type { BunPlugin } from "bun"
import { expect, test } from "bun:test"

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url))
const WORKER = `${ROOT}lab/terminals/worker.ts`
/** Everything here runs in calls of programs. */
const KERNEL = /^(lab|packages\/waffle\/kernel)\//
const Kind = { AtOnce: "import-statement", Later: "dynamic-import" } as const
interface Import {
  readonly path: string
  readonly kind: string
}
type Inputs = Readonly<Record<string, { readonly imports: readonly Import[] }>>

const receipts: BunPlugin = {
  name: "prepared receipt",
  setup(build) {
    const path = `${ROOT}packages/waffle/interrupt/prepared.ts`
    build.onResolve({ filter: /^#prepared-receipt$/ }, () => ({ path }))
  },
}
async function inputsOf(entry: string): Promise<Inputs> {
  const built = await Bun.build({
    entrypoints: [entry],
    root: ROOT,
    target: "browser",
    metafile: true,
    plugins: [receipts],
  })
  const { inputs } = built.metafile!
  return Object.fromEntries(
    Object.entries(inputs).map(([path, { imports }]) => [
      inRoot(path),
      { imports: imports.map(({ path, kind }) => ({ path: inRoot(path), kind })) },
    ]),
  )
}
const inRoot = (path: string): string => relative(ROOT, path)
/** With all that they import at once. */
function reached(inputs: Inputs, from: readonly string[]): ReadonlySet<string> {
  const found = new Set(from)
  for (const path of found)
    for (const next of inputs[path]?.imports ?? [])
      if (next.kind === Kind.AtOnce) found.add(next.path)
  return found
}

// A bundler that makes one file wraps every module that such an import can reach, also when the kernel has it anyway.
// Then its classes and constants are variables that anybody could change, and calls are slower.
test("what loads later imports nothing of the kernel that is there from the start", async () => {
  const inputs = await inputsOf(WORKER)
  const atOnce = reached(inputs, [inRoot(WORKER)])
  const later = Object.values(inputs)
    .flatMap(({ imports }) => imports)
    .filter(({ kind }) => kind === Kind.Later)
    .map(({ path }) => path)
  expect(later).toContain("packages/waffle/kernel/graphics/calls.ts")
  const both = Array.from(reached(inputs, later)).filter((path) => atOnce.has(path))
  expect(both.filter((path) => KERNEL.test(path))).toEqual([])
})
