import ts from "typescript-api"
import type { PackageProgram } from "./program.ts"

/** How the shipped modules load one another. */
export interface ModuleGraph {
  /** Whether evaluating a module, or anything it imports, does more than define its exports. */
  hasEffects(file: ts.SourceFile): boolean
  /** Whether `target` has finished loading by the time code in `file`'s module body runs. */
  loadsBefore(target: ts.SourceFile, file: ts.SourceFile): boolean
  /** The module an import statement names. */
  imported(declaration: ts.ImportDeclaration | ts.ExportDeclaration): ts.SourceFile | undefined
}

export function createModuleGraph({
  checker,
  files,
  effectful,
  path,
}: PackageProgram): ModuleGraph {
  const reachable = new Map<ts.SourceFile, ReadonlySet<ts.SourceFile>>()

  function imported(declaration: ts.ImportDeclaration | ts.ExportDeclaration) {
    const { moduleSpecifier } = declaration
    const target = moduleSpecifier && checker.getSymbolAtLocation(moduleSpecifier)?.valueDeclaration
    return target && ts.isSourceFile(target) ? target : undefined
  }

  const direct = new Map(
    files.map((file) => [
      file,
      file.statements
        .filter((node) => ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        .map(imported)
        .filter((target) => target !== undefined),
    ]),
  )

  function reach(from: ts.SourceFile): ReadonlySet<ts.SourceFile> {
    const cached = reachable.get(from)
    if (cached) return cached
    const seen = new Set([from])
    for (const file of seen) for (const next of direct.get(file) ?? []) seen.add(next)
    reachable.set(from, seen)
    return seen
  }

  return {
    imported,
    hasEffects: (file) => Array.from(reach(file)).some((module) => effectful.has(path(module))),
    // In an import cycle either side can run first.
    loadsBefore: (target, file) => !reach(target).has(file),
  }
}
