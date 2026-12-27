import { isBuiltin } from "node:module"
import type { BunPlugin } from "bun"
import { parse, type Node } from "acorn"
import { analyze } from "eslint-scope"
import { isListed, UnlistedGlobalError } from "./allowlist.ts"
import { sha256 } from "./canonical.ts"
import { PROGRAM_URL } from "./stacks.ts"

/** One deliberate defect: exact text of one source file, replaced in memory as the program builds. */
export interface Mutant {
  readonly name: string
  /** Absolute path of the source file. */
  readonly file: string
  readonly find: string
  readonly replace: string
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

function applyMutants(mutants: readonly Mutant[], text: string): string {
  return mutants.reduce((changed, mutant) => applyMutant(mutant, changed), text)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function mutantPlugin(file: string, mutants: readonly Mutant[], onApplied: () => void): BunPlugin {
  return {
    name: `mutants of ${file}`,
    setup(build) {
      const filter = new RegExp(`^${escapeRegExp(file)}$`)
      build.onLoad({ filter }, async ({ path }) => {
        const contents = applyMutants(mutants, await Bun.file(path).text())
        onApplied()
        return { contents, loader: "ts" }
      })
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

/** The code of `entry` and all that it imports, as the body of one function. */
export async function bundle(entry: string, mutants: readonly Mutant[]): Promise<string> {
  const applied = new Set<string>()
  const hostImports = new Set<string>()
  const plugins = [hostImportPlugin(hostImports)]
  // One plugin for each file, because the bundler asks only the first one that wants it.
  for (const [file, changes] of Map.groupBy(mutants, (mutant) => mutant.file)) {
    // Read before the build: a plugin's own error loses its message on the way out.
    applyMutants(changes, await Bun.file(file).text())
    plugins.push(mutantPlugin(file, changes, () => applied.add(file)))
  }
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
  const unused = mutants.find(({ file }) => !applied.has(file))
  if (unused) throw new Error(`Mutant ${unused.name}: ${entry} never loads its file`)
  return output.text()
}

export function programText(body: string): string {
  return `const module = { exports: {} }; let exports = module.exports\n${body}\nreturn module.exports`
}

export function parseProgram(body: string): Node {
  const text = `function program() {\n${programText(body)}\n}`
  return parse(text, { ecmaVersion: "latest", sourceType: "module", ranges: true })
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
export function freeNames(tree: Node): readonly string[] {
  // Two packages describe the same syntax tree with separate types.
  const scopes = analyze(tree as unknown as Parameters<typeof analyze>[0], {
    ecmaVersion: 2024,
    sourceType: "module",
  })
  const names = new Set(scopes.globalScope?.through.map(({ identifier }) => identifier.name))
  return Array.from(names).toSorted()
}

/** Everything that the program names has to be on the allowlist, or the host would answer. */
export function assertClosed(tree: Node, names: readonly string[]): void {
  if (importsAtRunTime(tree)) throw new Error("The program keeps an import() of the host")
  const unlisted = names.filter((name) => !isListed(name))
  if (unlisted.length > 0) throw new UnlistedGlobalError(unlisted)
}

/** Of the code alone: the bundler heads each module with a comment naming its path from here. */
export function fingerprintOf(body: string): string {
  return sha256(body.replace(/^\/\/ .*$/gm, ""))
}

/**
 * Bundle `entry` and everything it imports into a program that can run in a world. A suite may add
 * changes of its own to the defect it is asked for. Those of one file apply in their order.
 */
export async function buildProgram<Exports>(
  entry: string,
  ...mutants: readonly (Mutant | undefined)[]
): Promise<Program<Exports>> {
  const planted = mutants.filter((mutant) => mutant !== undefined)
  const body = await bundle(entry, planted)
  const tree = parseProgram(body)
  const globals = freeNames(tree)
  assertClosed(tree, globals)
  const bound = globals.filter((name) => name !== "undefined")
  // Already plain JavaScript: the marker keeps Bun from transpiling it again.
  const text = `// @bun\nexport function boot({ ${bound.join(", ")} }) {\n${programText(body)}\n}\n`
  const { boot } = await loadProgramModule<Pick<Program<Exports>, "boot">>(text)
  return { boot, globals, fingerprint: fingerprintOf(body) }
}

/** Revoking a URL releases the blob, but the loaded module still names it in errors. */
const programUrls = new Set<string>()

export function namesProgram(text: string): boolean {
  for (const url of programUrls) if (text.includes(url)) return true
  return false
}

export async function loadProgramModule<T>(text: string): Promise<T> {
  const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }))
  try {
    const loaded = (await import(url)) as T
    programUrls.add(url)
    return loaded
  } finally {
    URL.revokeObjectURL(url)
  }
}
