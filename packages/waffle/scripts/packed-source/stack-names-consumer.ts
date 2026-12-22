import assert from "node:assert/strict"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { NAME_TABLE } from "../stack-names.ts"

/** Runs a command in the consumer and returns what it printed. */
type Run = (command: string, args: readonly string[]) => Promise<string>

/** A private method that two packages claiming one program path always reach before throwing. */
const PRIVATE_METHOD = "planProgram"
const SOURCE = "programs/collection.ts"
const THROWN = 'throw new ProgramConflictError(path, "different or retiring'
const COMMAND = "node_modules/@waffle-os/runtime/dist/scripts/stack-names.js"
const TRACE = "trace.txt"
const BUNDLE = "stack-bundle"

const FAILING_APP = `
import { createRuntime } from "@waffle-os/runtime"
import { nodeWorkers } from "@waffle-os/runtime/adapter/node"
import { defineProgramPackage } from "@waffle-os/runtime/programs"
const claim = (name) =>
  defineProgramPackage({ name, programs: [{ path: "/bin/same", source: async () => new Uint8Array() }] })
const runtime = createRuntime({ workers: nodeWorkers() })
await runtime.programs.onDemand(claim("first"), claim("second")).then(
  () => { throw new Error("two packages claimed one program") },
  (error) => console.log(error.stack),
)
await runtime.dispose()
`

function thrownLine(source: string): number {
  const line = source.split("\n").findIndex((text) => text.includes(THROWN)) + 1
  assert.ok(line > 0, `${SOURCE} no longer throws where this check expects`)
  return line
}

async function restore(
  directory: string,
  trace: string,
  run: Run,
  maps: readonly string[],
): Promise<string> {
  assert.ok(!trace.includes(PRIVATE_METHOD), "The installed package kept a private name")
  writeFileSync(join(directory, TRACE), trace)
  const restored = await run("node", [COMMAND, TRACE].concat(maps))
  assert.match(restored, new RegExp(`${PRIVATE_METHOD}\\b`), `Name not restored:\n${restored}`)
  return restored
}

/** No browser file may carry the table, or the original names it exists to look up. */
export function assertNoNameTable(directory: string): void {
  const files = readdirSync(directory, { recursive: true, encoding: "utf8" })
  for (const file of files.filter((path) => /\.[cm]?js$/.test(path))) {
    const text = readFileSync(join(directory, file), "utf8")
    assert.ok(!text.includes(PRIVATE_METHOD), `${file} carries an original private name`)
    assert.ok(!text.includes(NAME_TABLE), `${file} carries the name table`)
  }
}

/**
 * Restores real traces from an installed package with the documented command: from its Node
 * output, from its TypeScript in Bun, and from an application's minified bundle.
 */
export async function stackNamesConsumer(
  directory: string,
  gitSource: string,
  run: Run,
): Promise<void> {
  const line = thrownLine(readFileSync(join(gitSource, SOURCE), "utf8"))
  const app = "failing-app.mjs"
  writeFileSync(join(directory, app), FAILING_APP)
  await restore(directory, await run("node", [app]), run, [])

  const source = await restore(directory, await run("bun", [app]), run, [])
  assert.ok(source.includes(`${SOURCE}:${line}:`), `Packing moved source lines:\n${source}`)

  // A browser build bundles the TypeScript. Only the Node Workers stay out, so Node can run it.
  await run("bun", [
    "build",
    app,
    "--minify",
    "--sourcemap=linked",
    "--target=browser",
    "--external=@waffle-os/runtime/adapter/node",
    `--outdir=${BUNDLE}`,
  ])
  assertNoNameTable(join(directory, BUNDLE))
  const bundled = await run("node", [join(BUNDLE, "failing-app.js")])
  const mapped = await restore(directory, bundled, run, ["--maps", BUNDLE])
  assert.ok(mapped.includes(`${SOURCE}:${line}:`), `The bundle's position is wrong:\n${mapped}`)
  console.log("stack traces: Node, Bun and bundled traces restored by the documented command")
}
