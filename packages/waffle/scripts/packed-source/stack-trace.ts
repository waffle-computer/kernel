import assert from "node:assert/strict"
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** Runs a command in the consumer and returns what it printed. */
type Run = (command: string, args: readonly string[]) => Promise<string>

/** A file that packing rewrites, and a private method in it that is on the stack when it throws. */
const SOURCE = "programs/collection.ts"
const PRIVATE_METHOD = "planProgram"
const APP = "failing-app.mjs"

/** Two packages that claim one program path. The arguments are the modules to load. */
const FAILING_APP = `
const [runtimeModule, workersModule, programsModule] = process.argv.slice(2)
const { createRuntime } = await import(runtimeModule)
const { nodeWorkers } = await import(workersModule)
const { defineProgramPackage } = await import(programsModule)
const claim = (name) =>
  defineProgramPackage({ name, programs: [{ path: "/bin/same", source: async () => new Uint8Array() }] })
const runtime = createRuntime({ workers: nodeWorkers() })
await runtime.programs.onDemand(claim("first"), claim("second")).then(
  () => { throw new Error("two packages claimed one program") },
  (error) => console.log(error.stack),
)
await runtime.dispose()
`

const appArguments = (root: string, extension: string) =>
  ["index", "adapter/node", "programs/index"].map((module) => join(root, `${module}.${extension}`))

/** A trace without its columns, which move when a constant is written in, or the package's path. */
function frames(trace: string, root: string): string {
  return trace.replaceAll(root, "").replaceAll(/:\d+(\)?)$/gm, "$1")
}

/**
 * Throws a real error in the installed package and in the repository's source. Both traces must
 * name the same functions, files and lines, so a trace from an application needs no translation.
 */
export async function assertPackedStackTrace(
  consumer: string,
  installed: string,
  gitSource: string,
  run: Run,
): Promise<void> {
  const [packed, git] = [realpathSync(installed), realpathSync(gitSource)]
  assert.notEqual(
    readFileSync(join(packed, SOURCE), "utf8"),
    readFileSync(join(git, SOURCE), "utf8"),
    `Packing no longer rewrites ${SOURCE}, so this check proves nothing`,
  )
  writeFileSync(join(consumer, APP), FAILING_APP)
  const trace = async (command: string, root: string, extension: string) =>
    frames(await run(command, [APP].concat(appArguments(root, extension))), root)
  const expected = await trace("bun", git, "ts")
  assert.match(expected, new RegExp(`${PRIVATE_METHOD} .*${SOURCE}:\\d+`), "The trace moved")
  assert.equal(await trace("bun", packed, "ts"), expected)
  // Node runs the emitted JavaScript, whose lines are its own. The names are still the source's.
  assert.match(await trace("node", join(packed, "dist"), "js"), new RegExp(`${PRIVATE_METHOD}\\b`))
  console.log("stack traces: the package has the repository's names and lines")
}
