import ts from "typescript-api"
import type { PackageProgram } from "./program.ts"
import type { References } from "./references.ts"
import { isConstList, wrapped } from "./syntax.ts"

export interface NamespaceUses {
  /** Modules whose namespace object goes somewhere the analysis does not follow. */
  readonly opaque: ReadonlySet<ts.SourceFile>
  /** Exports a binding pattern gives another name, whose uses are not followed either. */
  readonly rebound: ReadonlySet<ts.Declaration>
}

/** Finds what else could reach a module's exports besides imports and `namespace.name` reads. */
export function namespaceUses(
  { checker, files }: PackageProgram,
  references: References,
): NamespaceUses {
  const opaque = new Set<ts.SourceFile>()
  const rebound = new Set<ts.Declaration>()

  function moduleOf(specifier: ts.Expression | undefined): ts.SourceFile | undefined {
    const declaration = specifier && checker.getSymbolAtLocation(specifier)?.valueDeclaration
    return declaration && ts.isSourceFile(declaration) ? declaration : undefined
  }

  /** Whether every use of a name bound to a namespace reads one of its exports. */
  function readsExports(name: ts.Identifier): boolean {
    const bound = checker.getSymbolAtLocation(name)
    let reads = true
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === name.text && node !== name)
        reads &&= references.symbol(node) !== bound || isExportRead(node)
      ts.forEachChild(node, visit)
    }
    visit(name.getSourceFile())
    return reads
  }

  function readsPattern(name: ts.BindingName): boolean {
    if (ts.isIdentifier(name)) return readsExports(name)
    if (!ts.isObjectBindingPattern(name)) return false
    return name.elements.every((element) => rebind(name, element))
  }

  function rebind(pattern: ts.ObjectBindingPattern, element: ts.BindingElement): boolean {
    const key = element.propertyName ?? element.name
    if (element.dotDotDotToken || !ts.isIdentifier(key)) return false
    const property = checker.getTypeAtLocation(pattern).getProperty(key.text)
    if (!property) return false
    const alias = property.flags & ts.SymbolFlags.Alias
    const { valueDeclaration } = alias ? checker.getAliasedSymbol(property) : property
    if (valueDeclaration) rebound.add(valueDeclaration)
    return true
  }

  /** Whether an expression holding the namespace itself only reads its exports. */
  function readsNamespace(namespace: ts.Expression): boolean {
    const node = wrapped(namespace)
    const { parent } = node
    if (isExportRead(node) || ts.isExpressionStatement(parent)) return true
    if (!ts.isVariableDeclaration(parent) || !isConstList(parent.parent)) return false
    return readsPattern(parent.name)
  }

  /** Whether a promise of the namespace is awaited or chained into reads of its exports. */
  function readsPromise(promise: ts.Expression): boolean {
    const { parent } = wrapped(promise)
    if (ts.isAwaitExpression(parent)) return readsNamespace(parent)
    if (ts.isVoidExpression(parent) || ts.isExpressionStatement(parent)) return true
    if (!ts.isPropertyAccessExpression(parent) || !ts.isCallExpression(parent.parent)) return false
    const [callback] = parent.parent.arguments
    if (parent.name.text === "catch") return readsPromise(parent.parent)
    if (parent.name.text !== "then" || !callback || !ts.isArrowFunction(callback)) return false
    return callback.parameters.every((parameter) => readsPattern(parameter.name))
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const module = moduleOf(node.arguments[0])
      if (module && !readsPromise(node)) opaque.add(module)
    }
    if (ts.isImportDeclaration(node)) {
      const bindings = node.importClause?.namedBindings
      const module = moduleOf(node.moduleSpecifier)
      if (module && bindings && ts.isNamespaceImport(bindings) && !readsExports(bindings.name))
        opaque.add(module)
    }
    ts.forEachChild(node, visit)
  }
  for (const file of files) visit(file)
  return { opaque, rebound }
}

function isExportRead(node: ts.Expression): boolean {
  return ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node
}
