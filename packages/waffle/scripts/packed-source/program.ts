import { readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import ts from "typescript-api"

/** Runtime source that is rewritten. Everything else in the package ships as it is in Git. */
export const REWRITTEN = [
  "adapter",
  "browser",
  "core",
  "group",
  "interrupt",
  "link",
  "memory",
  "preview",
  "proc",
  "programs",
  "runtime",
  "vfs",
] as const
const REWRITTEN_FILES: ReadonlySet<string> = new Set([
  "index.ts",
  "runtime.ts",
  "support.ts",
  "workspaces.ts",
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
  readonly root: string
  readonly program: ts.Program
  readonly checker: ts.TypeChecker
  /** All shipped files. A use in any of them counts when a table is proven unable to change. */
  readonly files: readonly ts.SourceFile[]
  readonly rewritten: readonly ts.SourceFile[]
  /** Files an application can import by name. */
  readonly entries: readonly ts.SourceFile[]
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

function isRewritten(path: string): boolean {
  return (
    REWRITTEN_FILES.has(path) || REWRITTEN.some((directory) => path.startsWith(`${directory}/`))
  )
}

interface Manifest {
  readonly exports: Readonly<Record<string, Readonly<Record<string, string>>>>
  readonly sideEffects: readonly string[]
}

function entryPaths(manifest: Manifest): string[] {
  const targets = Object.values(manifest.exports).flatMap((conditions) => Object.values(conditions))
  return Array.from(new Set(targets.map((target) => target.replace(/^\.\//, "")))).filter(isSource)
}

/** A script's names are invisible to the analysis, so it may not import a rewritten module. */
function refuseScriptImports(root: string, paths: readonly string[]): void {
  for (const path of paths.filter((path) => /\.[mc]?js$/.test(path))) {
    const { importedFiles } = ts.preProcessFile(readFileSync(join(root, path), "utf8"), true, true)
    const relativeImport = importedFiles.find(({ fileName }) => fileName.startsWith("."))
    if (relativeImport)
      throw new Error(`${path} imports ${relativeImport.fileName}, which the rewrite cannot follow`)
  }
}

export function openPackage(root: string, options: ts.CompilerOptions): PackageProgram {
  const paths = listFiles(root).toSorted()
  refuseScriptImports(root, paths)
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
    root,
    program,
    checker: program.getTypeChecker(),
    files: sources.map(file),
    rewritten: sources.filter(isRewritten).map(file),
    entries: entryPaths(manifest).map(file),
    effectful: new Set(manifest.sideEffects.map((path) => path.replace(/^\.\//, ""))),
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
  if (next.split("\n").length !== code.split("\n").length)
    throw new Error(`${label}: an edit changed the number of lines`)
  return next
}
