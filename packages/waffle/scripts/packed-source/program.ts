import { readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import ts from "typescript-api"

/** Runtime source that is rewritten. Everything else in the package ships as it is in Git. */
export const REWRITTEN = [
  "browser",
  "core",
  "group",
  "interrupt",
  "kernel",
  "link",
  "memory",
  "preview",
  "proc",
  "programs",
  "store",
  "vfs",
] as const
const REWRITTEN_FILES: ReadonlySet<string> = new Set([
  "index.ts",
  "runtime.ts",
  "support.ts",
  "workspaces.ts",
  "adapter.ts",
])
/** Generated from the shipped source after it is rewritten, so never an input. */
const GENERATED = "dist"
const INSTALLED = "node_modules"

export interface TextEdit {
  readonly start: number
  readonly end: number
  readonly text: string
}

/** Every TypeScript file one package ships, bound as one program. */
export interface PackageProgram {
  readonly checker: ts.TypeChecker
  /** Every shipped TypeScript file. */
  readonly files: readonly ts.SourceFile[]
  readonly rewritten: readonly ts.SourceFile[]
  /** Shipped scripts, parsed but not part of the program. */
  readonly scripts: readonly ts.SourceFile[]
  /** Files the manifest says do work when they load. */
  readonly effectful: ReadonlySet<string>
  path(file: ts.SourceFile): string
}

function listFiles(root: string, directory = ""): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = directory ? `${directory}/${entry.name}` : entry.name
    if (!entry.isDirectory()) return [path]
    return path === GENERATED || entry.name === INSTALLED ? [] : listFiles(root, path)
  })
}

const isSource = (path: string) => path.endsWith(".ts") && !path.endsWith(".d.ts")

const isScript = (path: string) => /\.[mc]?js$/.test(path)

const parseScript = (root: string, path: string): ts.SourceFile =>
  ts.createSourceFile(
    resolve(root, path),
    readFileSync(join(root, path), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  )

function isRewritten(path: string): boolean {
  return (
    REWRITTEN_FILES.has(path) || REWRITTEN.some((directory) => path.startsWith(`${directory}/`))
  )
}

interface Manifest {
  readonly sideEffects: readonly string[]
}

const PATTERN = /[*?[\]{}!()]/

/**
 * The files `sideEffects` lists. Only a plain `./path` is understood. Bundlers match anything else
 * as a pattern, so one that could cover a shipped file fails the pack.
 */
function effectfulPaths({ sideEffects }: Manifest, shipped: readonly string[]): string[] {
  return sideEffects.map((entry) => {
    const path = entry.replace(/^\.\//, "")
    const start = path.search(PATTERN)
    if (entry !== path && start < 0) return path
    const fixed = entry === path ? "" : path.slice(0, start)
    if (shipped.some((file) => file.startsWith(fixed)))
      throw new Error(`sideEffects has the pattern ${entry}. List each file as ./path instead`)
    return path
  })
}

/** Every line ending the parser knows, so U+2028 and U+2029 count too. */
const LINE_ENDING = /\r\n|[\n\r\u2028\u2029]/g

/** The line endings in some source, in order. */
export const lineEndings = (code: string): string[] => code.match(LINE_ENDING) ?? []

export function openPackage(root: string, options: ts.CompilerOptions): PackageProgram {
  const paths = listFiles(root).toSorted()
  const sources = paths.filter(isSource)
  const program = ts.createProgram(
    sources.map((path) => resolve(root, path)),
    { ...options, noEmit: true },
  )
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Manifest
  const file = (path: string) => {
    const found = program.getSourceFile(resolve(root, path))
    if (!found) throw new Error(`The package program has no ${path}`)
    return found
  }
  return {
    checker: program.getTypeChecker(),
    files: sources.map(file),
    rewritten: sources.filter(isRewritten).map(file),
    scripts: paths.filter(isScript).map((path) => parseScript(root, path)),
    effectful: new Set(effectfulPaths(manifest, paths)),
    path: (source) => relative(root, source.fileName).replaceAll("\\", "/"),
  }
}

/** Applies edits that may not overlap. The number of lines never changes, so positions still match. */
export function applyEdits(code: string, edits: readonly TextEdit[], label: string): string {
  let next = ""
  let from = 0
  for (const edit of edits.toSorted((a, b) => a.start - b.start || a.end - b.end)) {
    if (edit.start < from) throw new Error(`${label}: two edits overlap at ${edit.start}`)
    next += code.slice(from, edit.start) + edit.text
    from = edit.end
  }
  next += code.slice(from)
  if (lineEndings(next).length !== lineEndings(code).length)
    throw new Error(`${label}: an edit changed the number of lines`)
  return next
}
