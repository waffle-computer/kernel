/**
 * Decides whether an import can go once nothing reads it. This reads only this repository's source.
 *
 * A module is safe to skip only if everything that loads with it comes from static imports of
 * shipped files or of modules built into Node and Bun, none of it is listed in `sideEffects`, and
 * none of it awaits while it loads, has an `import()` or uses `node:module`. Any other import stays
 * as it is in Git. A module that changes state while it loads and is not listed breaks what the
 * manifest promises, so any bundler may drop it.
 */
import ts from "typescript-api"
import type { PackageProgram } from "./program.ts"
import { findNode, refuse, unwrap } from "./syntax.ts"

/** The module an import loads, whichever module the name is declared in. */
interface ImportedModule {
  /** Whether loading it, or anything it loads, might do more than define exports. */
  readonly hasEffects: boolean
  /** Whether it has finished loading by the time code in `file`'s module body runs. */
  loadsBefore(file: ts.SourceFile): boolean
}

/** How the shipped modules load one another. */
export interface ModuleGraph {
  /** The module a name is imported from, or nothing for a name the file declares itself. */
  importedFrom(name: ts.Expression): ImportedModule | undefined
}

const UNKNOWN: ImportedModule = { hasEffects: true, loadsBefore: () => false }
/** Built into Node and Bun, and loads nothing else. `node:module` can load any file. */
const BUILT_IN = /^(node:(?!module$)|bun$|bun:)/

/** Whether this is an `import()`. One in a function counts too, because loading may call it. */
const isDynamicImport = (node: ts.Node): boolean =>
  ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword

const isAwait = (node: ts.Node): boolean =>
  ts.isAwaitExpression(node) ||
  // The one in `for await`.
  node.kind === ts.SyntaxKind.AwaitKeyword ||
  (ts.isVariableDeclarationList(node) &&
    (node.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.AwaitUsing)

const isFunctionBody = (node: ts.Node): boolean =>
  ts.isFunctionLike(node.parent) && "body" in node.parent && node.parent.body === node

/** Whether a module's importers wait for it, so skipping it could change what loads first. */
const awaitsWhileLoading = (node: ts.Node): boolean =>
  isAwait(node) && !ts.findAncestor(node, isFunctionBody)

const REQUIRE = "require"
const REQUIRE_OWNERS: ReadonlySet<string> = new Set(["globalThis", "import.meta", "module"])

const ownsRequire = (object: ts.Expression): boolean => REQUIRE_OWNERS.has(unwrap(object).getText())

/** Whether this names the loader `require`, and not a member of something else with that name. */
function isRequire(node: ts.Node): boolean {
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return node.argumentExpression.text === REQUIRE && ownsRequire(node.expression)
  if (!ts.isIdentifier(node) || node.text !== REQUIRE) return false
  const { parent } = node
  if (ts.isPropertyAccessExpression(parent) && parent.name === node)
    return ownsRequire(parent.expression)
  if (ts.isShorthandPropertyAssignment(parent)) return true
  const isMember =
    ts.isClassElement(parent) || ts.isTypeElement(parent) || ts.isObjectLiteralElement(parent)
  return !(isMember && parent.name === node)
}

/** Packing follows imports to see what loads with a module, and `require` would load more. */
export function refuseRequire(file: ts.SourceFile, path: string): void {
  refuse(file, path, isRequire, "uses require(), which packing does not follow. Use import")
}

/** The module a statement names, if the statement loads one when the program runs. */
function loadedName(statement: ts.Statement): ts.Expression | undefined {
  if (ts.isImportDeclaration(statement))
    return statement.importClause?.isTypeOnly ? undefined : statement.moduleSpecifier
  if (ts.isExportDeclaration(statement))
    return statement.isTypeOnly ? undefined : statement.moduleSpecifier
  return undefined
}

export function createModuleGraph(source: PackageProgram): ModuleGraph {
  const { checker, effectful, path } = source
  const shipped: ReadonlySet<ts.SourceFile> = new Set(source.files)
  const modules = new Map<ts.SourceFile, ImportedModule>()

  function shippedModule(specifier: ts.Expression): ts.SourceFile | undefined {
    const target = checker.getSymbolAtLocation(specifier)?.valueDeclaration
    return target && ts.isSourceFile(target) && shipped.has(target) ? target : undefined
  }

  /** The shipped modules a module loads itself, or nothing if it might load any other. */
  function directImports(file: ts.SourceFile): ts.SourceFile[] | undefined {
    if (file.statements.some(ts.isImportEqualsDeclaration)) return undefined
    if (findNode(file, (node) => isDynamicImport(node) || awaitsWhileLoading(node)))
      return undefined
    const targets: ts.SourceFile[] = []
    for (const statement of file.statements) {
      const specifier = loadedName(statement)
      if (!specifier) continue
      const target = shippedModule(specifier)
      if (target) targets.push(target)
      else if (!ts.isStringLiteral(specifier) || !BUILT_IN.test(specifier.text)) return undefined
    }
    return targets
  }

  const direct = new Map(source.files.map((file) => [file, directImports(file)]))

  /** Every module that loads with one, or nothing if that is not certain. */
  function reach(from: ts.SourceFile): ReadonlySet<ts.SourceFile> | undefined {
    const seen = new Set([from])
    for (const file of seen) {
      const next = direct.get(file)
      if (!next) return undefined
      for (const target of next) seen.add(target)
    }
    return seen
  }

  function load(file: ts.SourceFile): ImportedModule {
    const reached = reach(file)
    if (!reached) return UNKNOWN
    return {
      hasEffects: Array.from(reached).some((module) => effectful.has(path(module))),
      // In an import cycle either side can run first.
      loadsBefore: (other) => !reached.has(other),
    }
  }

  function importedFrom(name: ts.Expression): ImportedModule | undefined {
    const symbol = checker.getSymbolAtLocation(name)
    if (!symbol) return UNKNOWN
    if (!(symbol.flags & ts.SymbolFlags.Alias)) return undefined
    const statement = symbol.declarations
      ?.map((declaration) => ts.findAncestor(declaration, ts.isImportDeclaration))
      .find((found) => found !== undefined)
    const file = statement && shippedModule(statement.moduleSpecifier)
    if (!file) return UNKNOWN
    const module = modules.get(file) ?? load(file)
    modules.set(file, module)
    return module
  }

  return { importedFrom }
}
