import ts from "typescript-api"
import type { PackageProgram } from "./program.ts"
import { isMemberAccess, type References } from "./references.ts"
import { isConstList, wrapped } from "./syntax.ts"

export interface NamespaceUses {
  /** Modules whose namespace object is used in any way but `namespace.name`. */
  readonly opaque: ReadonlySet<ts.SourceFile>
  /** Exports a binding pattern gives another name, whose uses are not followed. */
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

  const readsMembers = (bound: ts.Symbol | undefined): boolean =>
    bound !== undefined && references.uses(bound).every(isMemberAccess)

  function readsPattern(name: ts.BindingName): boolean {
    if (ts.isIdentifier(name)) return readsMembers(references.symbol(name))
    if (!ts.isObjectBindingPattern(name)) return false
    return name.elements.every((element) => rebind(name, element))
  }

  function rebind(pattern: ts.ObjectBindingPattern, element: ts.BindingElement): boolean {
    const key = element.propertyName ?? element.name
    if (element.dotDotDotToken || !ts.isIdentifier(key)) return false
    const property = checker.getTypeAtLocation(pattern).getProperty(key.text)
    if (!property) return false
    const alias = property.flags & ts.SymbolFlags.Alias
    const target = alias ? checker.getAliasedSymbol(property) : property
    // A binding pattern takes a namespace out of its module, and its uses are not followed.
    if (target.flags & ts.SymbolFlags.ValueModule) return false
    if (target.valueDeclaration) rebound.add(target.valueDeclaration)
    return true
  }

  /** Whether an expression holding the namespace itself only reads its exports. */
  function readsNamespace(namespace: ts.Expression): boolean {
    const { parent } = wrapped(namespace)
    if (isMemberAccess(namespace) || ts.isExpressionStatement(parent)) return true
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
    ts.forEachChild(node, visit)
  }
  for (const file of files) {
    visit(file)
    const module = checker.getSymbolAtLocation(file)
    if (module && !readsMembers(module)) opaque.add(file)
  }
  return { opaque, rebound }
}
