import assert from "node:assert/strict"
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** Runs a command in the consumer and returns what it printed. */
type Run = (command: string, args: readonly string[]) => Promise<string>

/** A file that packing rewrites, and a private function in it that is on the stack when it throws. */
const SOURCE = "preview/preview-host.ts"
const PRIVATE_FUNCTION = "rootOrigin"
const APP = "failing-app.mjs"

/** A preview for an origin that is no web page's. The argument is the module to load. */
const FAILING_APP = `
const { createPreviewHostRelay } = await import(process.argv[2])
try {
  createPreviewHostRelay({}, "owner", { port: 80, origin: "ftp://localhost/", originPort() {} })
  throw new Error("a preview took an origin that is no web page's")
} catch (error) {
  console.log(error.stack)
}
`

const appArguments = (root: string, extension: string) => [
  join(root, `${SOURCE.slice(0, -"ts".length)}${extension}`),
]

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
  assert.match(expected, new RegExp(`${PRIVATE_FUNCTION} .*${SOURCE}:\\d+`), "The trace moved")
  assert.equal(await trace("bun", packed, "ts"), expected)
  // Node runs the emitted JavaScript, whose lines are its own. The names are still the source's.
  assert.match(
    await trace("node", join(packed, "dist"), "js"),
    new RegExp(`${PRIVATE_FUNCTION}\\b`),
  )
  console.log("stack traces: the package has the repository's names and lines")
}
