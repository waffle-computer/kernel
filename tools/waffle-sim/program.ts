import { isBuiltin } from "node:module"
import type { BunPlugin } from "bun"
import { parse, type Node } from "acorn"
import { analyze } from "eslint-scope"
import { isListed, UnlistedGlobalError } from "./allowlist.ts"
import { sha256 } from "./canonical.ts"
import { IMPORT_SCRIPT, requestScripts } from "./scripts.ts"

/** One deliberate defect: exact text of one source file, replaced in memory as the program builds. */
export interface Mutant {
  readonly name: string
  /** Absolute path of the source file. */
  readonly file: string
  readonly find: string
  readonly replace: string
}

/** One source file that a program loads another file for, such as a model of what it does. */
export interface StandIn {
  /** Absolute path of the file that is left out. */
  readonly file: string
  /** Absolute path of the file that has its exports instead. */
  readonly by: string
}

/** The globals a program is started with, by name. */
export type ProgramGlobals = Readonly<Record<string, unknown>>

/** One actor's code. Each `boot` evaluates every module again, with its own module state. */
export interface Program<Exports = unknown> {
  boot(globals: ProgramGlobals): Exports
  /** The globals this program names, all of them on the allowlist. */
  readonly globals: readonly string[]
  /** Identifies the code, whatever machine or directory it was built in. */
  readonly fingerprint: string
}

/** Stands in for `import.meta.url`, which would otherwise carry this machine's paths. */
const PROGRAM_URL = "https://program.invalid/main.js"

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1
}

function applyMutant(mutant: Mutant, text: string): string {
  const found = occurrences(text, mutant.find)
  if (found !== 1) {
    throw new Error(`Mutant ${mutant.name}: its source text occurs ${found} times, expected once`)
  }
  return text.replace(mutant.find, () => mutant.replace)
}

/** Matches one file by its absolute path. */
function onlyFile(path: string): RegExp {
  return new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)
}

function mutantPlugin(mutant: Mutant, onApplied: () => void): BunPlugin {
  return {
    name: `mutant ${mutant.name}`,
    setup(build) {
      build.onLoad({ filter: onlyFile(mutant.file) }, async ({ path }) => {
        const contents = applyMutant(mutant, await Bun.file(path).text())
        onApplied()
        return { contents, loader: "ts" }
      })
    },
  }
}

function standInPlugin({ file, by }: StandIn): BunPlugin {
  return {
    name: "stand-in",
    setup(build) {
      const contents = `export * from ${JSON.stringify(by)}`
      build.onLoad({ filter: onlyFile(file) }, () => ({ contents, loader: "ts" }))
    },
  }
}

/** For a browser, the bundler would put an empty module in place of a host one and say nothing. */
function hostImportPlugin(found: Set<string>): BunPlugin {
  return {
    name: "host imports",
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, ({ path }) => {
        if (isBuiltin(path)) found.add(path)
        return undefined
      })
    },
  }
}

async function bundle(
  entry: string,
  mutant: Mutant | undefined,
  standIns: readonly StandIn[],
): Promise<string> {
  let applied = false
  const hostImports = new Set<string>()
  const plugins = standIns.map(standInPlugin).concat(hostImportPlugin(hostImports))
  if (mutant) plugins.push(mutantPlugin(mutant, () => (applied = true)))
  // Read before the build: a plugin's own error loses its message on the way out.
  if (mutant) applyMutant(mutant, await Bun.file(mutant.file).text())
  const result = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    // One function body per program: evaluation waits for `boot`, and lazy imports are inlined.
    format: "cjs",
    define: { "import.meta.url": JSON.stringify(PROGRAM_URL) },
    plugins,
  })
  if (hostImports.size > 0) {
    throw new Error(`The program imports from the host: ${Array.from(hostImports).join(", ")}`)
  }
  const [output, ...others] = result.outputs
  if (!output || others.length > 0) throw new Error(`${entry} did not build to one file`)
  if (mutant && !applied) throw new Error(`Mutant ${mutant.name}: ${entry} never loads its file`)
  return output.text()
}

/** The program's body needs these, and declares none of its own. */
const MODULE_NAMES = new Set(["module", "exports"])

function programText(body: string): string {
  return `const module = { exports: {} }; let exports = module.exports\n${body}\nreturn module.exports`
}

/** The ranges in the tree are those of `body`. */
function parseProgram(body: string): Node {
  return parse(body, { ecmaVersion: "latest", sourceType: "module", ranges: true })
}

/** Whether the program would load a module as it runs. Its own functions may be named `import`. */
function importsAtRunTime(tree: Node): boolean {
  const rest: unknown[] = [tree]
  while (rest.length > 0) {
    const value = rest.pop()
    if (typeof value !== "object" || value === null) continue
    if ((value as Partial<Node>).type === "ImportExpression") return true
    for (const child of Object.values(value)) rest.push(child)
  }
  return false
}

/** The names the program leaves free. */
function freeNames(tree: Node): readonly string[] {
  // Two packages describe the same syntax tree with separate types.
  const scopes = analyze(tree as unknown as Parameters<typeof analyze>[0], {
    ecmaVersion: 2024,
    sourceType: "module",
  })
  const names = new Set(scopes.globalScope?.through.map(({ identifier }) => identifier.name))
  return Array.from(names.difference(MODULE_NAMES)).toSorted()
}

function assertClosed(tree: Node, names: readonly string[]): void {
  if (importsAtRunTime(tree)) throw new Error("The program keeps an import() of the host")
  const unlisted = names.filter((name) => !isListed(name))
  if (unlisted.length > 0) throw new UnlistedGlobalError(unlisted)
}

/** Bundle `entry` and everything it imports into a program that can run in a world. */
export async function buildProgram<Exports>(
  entry: string,
  mutant?: Mutant,
  standIns: readonly StandIn[] = [],
): Promise<Program<Exports>> {
  const bundled = await bundle(entry, mutant, standIns)
  const tree = parseProgram(bundled)
  const globals = freeNames(tree)
  assertClosed(tree, globals)
  const body = requestScripts(bundled, tree)
  const bound = globals.filter((name) => name !== "undefined").concat(IMPORT_SCRIPT)
  // Already plain JavaScript: the marker keeps Bun from transpiling it again.
  const text = `// @bun\nexport function boot({ ${bound.join(", ")} }) {\n${programText(body)}\n}\n`
  const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }))
  try {
    const { boot } = (await import(url)) as Pick<Program<Exports>, "boot">
    // The bundler heads each module with a comment naming its path from here.
    return { boot, globals, fingerprint: sha256(body.replace(/^\/\/ .*$/gm, "")) }
  } finally {
    URL.revokeObjectURL(url)
  }
}
