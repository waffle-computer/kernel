import ts from "typescript-api"
import type { PackageProgram } from "./program.ts"
import { isInType, isModuleConst, isWritten, unwrap, wrapped } from "./syntax.ts"

/** Resolves names to the declaration they are bound to, never by how they are spelled. */
export interface References {
  symbol(node: ts.Identifier): ts.Symbol | undefined
  /**
   * Every expression in the shipped files that names a symbol when the program runs, under any
   * name an import or export gives it. `namespace.name` is a use of `name`.
   */
  uses(symbol: ts.Symbol): readonly ts.Expression[]
  /** Whether a name with this spelling does not resolve, so it could refer to anything. */
  isUnresolved(name: string): boolean
  /** The `Object` function an expression is bound to, directly or through a `const` alias. */
  objectFunction(node: ts.Expression): string | undefined
}

const GLOBAL_OBJECT = "Object"

/** Names that bind, import or export, or that only a type mentions, are not uses. */
function isInert(node: ts.Identifier): boolean {
  const { parent } = node
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return true
  if (ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isNamespaceExport(parent))
    return true
  const reads = ts.isPropertyAccessExpression(parent) || ts.isShorthandPropertyAssignment(parent)
  // Every other syntax with a name declares it.
  if (!reads && "name" in parent && parent.name === node) return true
  return isInType(node)
}

/** `ns.Table` is a use of the table as much as `Table` is. */
function useExpression(node: ts.Identifier): ts.Expression {
  const { parent } = node
  return ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node
}

/** Whether an expression is the object of a plain `object.name`. */
export function isMemberAccess(node: ts.Expression): boolean {
  const object = wrapped(node)
  const { parent } = object
  return (
    ts.isPropertyAccessExpression(parent) &&
    parent.expression === object &&
    ts.isIdentifier(parent.name)
  )
}

export function createReferences({ checker, program, files }: PackageProgram): References {
  const functions = new Map<ts.Symbol, string | undefined>()
  const uses = new Map<ts.Symbol | ts.Declaration, ts.Expression[]>()
  /** The checker can make more than one symbol for a module, all with one declaration. */
  const keyOf = (bound: ts.Symbol) => bound.valueDeclaration ?? bound
  const unresolved = new Set<string>()

  function symbol(node: ts.Identifier): ts.Symbol | undefined {
    const own =
      ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node)
    return own && own.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(own) : own
  }

  function record(node: ts.Identifier): void {
    const bound = symbol(node)
    if (!bound) return void unresolved.add(node.text)
    const found = uses.get(keyOf(bound)) ?? []
    found.push(useExpression(node))
    uses.set(keyOf(bound), found)
  }

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && !isInert(node)) record(node)
    ts.forEachChild(node, visit)
  }
  for (const file of files) visit(file)

  const isGlobalObject = (declaration: ts.Symbol | ts.Declaration | undefined): boolean =>
    declaration !== undefined &&
    "kind" in declaration &&
    ts.isVariableDeclaration(declaration) &&
    declaration.name.getText() === GLOBAL_OBJECT &&
    program.isSourceFileDefaultLibrary(declaration.getSourceFile())

  function refuseChange(node: ts.Node): void {
    const file = node.getSourceFile()
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file))
    throw new Error(`${file.fileName}:${line + 1} could change a member of Object`)
  }

  /**
   * A frozen table stays frozen only while `Object.freeze` is the built-in, so no shipped source
   * may change `Object`. An application that replaces built-ins before it loads this package is
   * out of scope.
   */
  function refuseObjectChanges(): void {
    for (const [declaration, found] of uses) {
      if (!isGlobalObject(declaration)) continue
      for (const use of found)
        if (!isMemberAccess(use) || isWritten(wrapped(use).parent as ts.Expression))
          refuseChange(use)
    }
    const visitWrite = (node: ts.Node): void => {
      const replaced = ts.isPropertyAccessExpression(node) && node.name.text === GLOBAL_OBJECT
      if (replaced && isWritten(node)) refuseChange(node)
      ts.forEachChild(node, visitWrite)
    }
    for (const file of files) visitWrite(file)
  }

  function aliasedFunction(node: ts.Identifier): string | undefined {
    const bound = symbol(node)
    if (!bound) return undefined
    if (functions.has(bound)) return functions.get(bound)
    functions.set(bound, undefined)
    const declaration = bound.valueDeclaration
    const name =
      declaration && isModuleConst(declaration)
        ? objectFunction(declaration.initializer!)
        : undefined
    functions.set(bound, name)
    return name
  }

  function objectFunction(node: ts.Expression): string | undefined {
    const target = unwrap(node)
    if (ts.isIdentifier(target)) return aliasedFunction(target)
    if (!ts.isPropertyAccessExpression(target) || !ts.isIdentifier(target.expression))
      return undefined
    return isGlobalObject(symbol(target.expression)?.valueDeclaration)
      ? target.name.text
      : undefined
  }

  refuseObjectChanges()
  return {
    symbol,
    uses: (bound) => uses.get(keyOf(bound)) ?? [],
    isUnresolved: (name) => unresolved.has(name),
    objectFunction,
  }
}
