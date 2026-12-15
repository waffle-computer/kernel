// Node runs repository scripts and program build tools directly without a bundler, so their
// static import graphs must resolve as written and use erasable TypeScript syntax only.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { test } from "node:test"

const repository = resolve(import.meta.dirname, "..")
// A value import or re-export (not `import type`), or a bare side-effect import.
const staticImport =
  /^\s*(?:(?:import|export)\s+(?!type\s)(?:[\w$*{},\s]|\bas\b)*?\sfrom\s+|import\s+)["']([^"']+)["']/gm

const NODE_TOOL_ENTRIES = [
  "tools/program-build-tools.ts",
  "tools/program-derivation.ts",
  "tools/program-optimize.ts",
  "tools/program-wafflify.ts",
  "tools/program-wasi-command.ts",
] as const

function scratch<T>(run: (directory: string) => T): T {
  const parent = resolve(repository, ".build")
  mkdirSync(parent, { recursive: true })
  const directory = mkdtempSync(resolve(parent, "node-scripts-"))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** The `.ts` files a package script hands to `node`, as `node [flags] <file>...`. */
function nodeScriptEntries(directory: string, script: string): string[] {
  return script.split(/&&|\|\||;/).flatMap((command) => {
    const words = command.trim().split(/\s+/)
    const node = words.findIndex((word) => word === "node")
    if (node === -1 || words.slice(0, node).some((word) => !word.includes("="))) return []
    return words
      .slice(node + 1)
      .filter((word) => word.endsWith(".ts"))
      .flatMap((pattern) => globSync(pattern, { cwd: directory }))
      .map((path) => resolve(directory, path))
  })
}

function nodeRunFiles(root = repository): string[] {
  const packagesDir = resolve(root, "packages")
  const directories = [root].concat(
    existsSync(packagesDir)
      ? readdirSync(packagesDir).map((name) => resolve(packagesDir, name))
      : [],
  )
  return directories.flatMap((directory) => {
    const manifest = resolve(directory, "package.json")
    if (!existsSync(manifest)) return []
    const { scripts = {} } = JSON.parse(readFileSync(manifest, "utf8")) as {
      scripts?: Record<string, string>
    }
    return Object.values(scripts).flatMap((script) => nodeScriptEntries(directory, script))
  })
}

function scanFileImports(file: string, pending: string[], unresolved: string[]): void {
  for (const [, specifier] of readFileSync(file, "utf8").matchAll(staticImport)) {
    if (!specifier?.startsWith(".")) continue
    const target = resolve(dirname(file), specifier)
    // A package's build output exists only after its build, which runs before these scripts.
    if (relative(repository, target).split("/").includes("dist")) continue
    if (!existsSync(target)) {
      unresolved.push(`${relative(repository, file)} -> ${specifier}`)
      continue
    }
    if (target.endsWith(".ts")) pending.push(target)
  }
}

/** Walk each entry's static graph the way Node resolves it: every relative specifier must name
 * an existing file as written, since Node maps no `.js` specifier to a `.ts` source. */
function nodeStaticGraph(entries: readonly string[]): { files: string[]; unresolved: string[] } {
  const seen = new Set<string>()
  const unresolved: string[] = []
  const pending = Array.from(entries)
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) continue
    seen.add(file)
    scanFileImports(file, pending, unresolved)
  }
  return { files: Array.from(seen), unresolved }
}

test("nodeRunFiles discovers Node-executed TypeScript entries from package scripts and globs", () => {
  scratch((fixtureRoot) => {
    const pkgDir = resolve(fixtureRoot, "packages/sample")
    mkdirSync(resolve(fixtureRoot, "scripts"), { recursive: true })
    mkdirSync(resolve(pkgDir, "tests"), { recursive: true })
    const rootEntry = resolve(fixtureRoot, "scripts/root-entry.ts")
    const globA = resolve(pkgDir, "tests/a.test.ts")
    const globB = resolve(pkgDir, "tests/b.test.ts")
    const chained = resolve(pkgDir, "tests/chained.ts")
    for (const file of [rootEntry, globA, globB, chained]) writeFileSync(file, "export {}\n")
    writeFileSync(
      resolve(fixtureRoot, "package.json"),
      JSON.stringify({
        scripts: {
          run: "FOO=1 node scripts/root-entry.ts",
          ignored: "bun scripts/root-entry.ts",
        },
      }),
    )
    writeFileSync(
      resolve(pkgDir, "package.json"),
      JSON.stringify({
        scripts: {
          test: "node --test tests/*.test.ts && BAR=2 node tests/chained.ts",
          notNode: "echo node tests/chained.ts",
        },
      }),
    )
    const discovered = nodeRunFiles(fixtureRoot).toSorted()
    assert.deepEqual(discovered, [rootEntry, globA, globB, chained].toSorted())
  })
})

test("every Node-executed tool and package script loads with erasable TypeScript", () => {
  const entries = Array.from(
    new Set(NODE_TOOL_ENTRIES.map((file) => resolve(repository, file)).concat(nodeRunFiles())),
  )
  assert.ok(entries.length >= NODE_TOOL_ENTRIES.length, "the scan must cover Node tool entries")
  const { files, unresolved } = nodeStaticGraph(entries)
  assert.deepEqual(unresolved, [], "a script Node runs statically imports a path it cannot resolve")
  // Node strips types without transforming them, so every module it loads must be erasable.
  const check = `import { stripTypeScriptTypes } from "node:module"
import { readFileSync } from "node:fs"
const failed = []
for (const file of JSON.parse(process.argv[1])) {
  try { stripTypeScriptTypes(readFileSync(file, "utf8")) } catch (error) { failed.push(file + ": " + error.code) }
}
console.log(JSON.stringify(failed))`
  const output = execFileSync(
    "node",
    [
      "--disable-warning=ExperimentalWarning",
      "--input-type=module",
      "--eval",
      check,
      JSON.stringify(files),
    ],
    { encoding: "utf8" },
  )
  assert.deepEqual(JSON.parse(output), [])
})
