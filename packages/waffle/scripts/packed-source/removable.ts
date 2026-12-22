import ts from "typescript-api"
import type { Constants } from "./constants.ts"
import type { ModuleGraph } from "./modules.ts"
import type { Names } from "./names.ts"
import type { TextEdit } from "./program.ts"
import { isModuleConst, unwrap } from "./syntax.ts"

const MARK = "/* @__PURE__ */ "

/** Why an unused initializer has to stay. */
export const InitializerDoubt = {
  argument: "it freezes something other than an object or array written in place",
  loading: "it reads a name that may not be initialized yet",
  expression: "it runs code that is not proven free of effects",
} as const
export type InitializerDoubt = (typeof InitializerDoubt)[keyof typeof InitializerDoubt]

/**
 * Marks `Object.freeze` calls that a bundler may drop when nothing uses the constant they
 * initialize. A call is marked only when evaluating it, arguments included, cannot throw and
 * changes nothing.
 */
export function removableEdits(
  names: Names,
  constants: Constants,
  graph: ModuleGraph,
  file: ts.SourceFile,
  /** This file's constant reads that are now values, so evaluating them reads no table. */
  replaced: ReadonlySet<ts.Node>,
): { edits: TextEdit[]; left: InitializerDoubt[] } {
  const edits: TextEdit[] = []
  const left: InitializerDoubt[] = []

  /** Module bodies run top to bottom, so a name is ready once its own declaration has run. */
  function isReady(node: ts.Identifier): boolean {
    if (node.text === "undefined") return true
    const module = graph.importedFrom(node)
    if (module) return module.loadsBefore(file)
    const declaration = names.declaration(node)
    if (!declaration || declaration.getSourceFile() !== file) return false
    if (ts.isFunctionDeclaration(declaration)) return declaration.body !== undefined
    return isModuleConst(declaration) && declaration.end <= node.getStart(file)
  }

  /** Any other key could throw, because its name may not be initialized yet. */
  const isLiteralKey = (key: ts.Expression): boolean =>
    ts.isStringLiteralLike(key) || ts.isNumericLiteral(key) || replaced.has(unwrap(key))

  function propertyDoubt(property: ts.ObjectLiteralElementLike): InitializerDoubt | undefined {
    if (ts.isSpreadAssignment(property)) return InitializerDoubt.expression
    if (ts.isComputedPropertyName(property.name) && !isLiteralKey(property.name.expression))
      return InitializerDoubt.expression
    if (ts.isPropertyAssignment(property)) return doubt(property.initializer)
    if (ts.isShorthandPropertyAssignment(property))
      return isReady(property.name) ? undefined : InitializerDoubt.loading
    // Freezing an object calls none of its methods and accessors.
    return ts.isMethodDeclaration(property) || ts.isAccessor(property)
      ? undefined
      : InitializerDoubt.expression
  }

  function firstDoubt<T>(
    nodes: readonly T[],
    find: (node: T) => InitializerDoubt | undefined,
  ): InitializerDoubt | undefined {
    for (const node of nodes) {
      const found = find(node)
      if (found) return found
    }
    return undefined
  }

  function freezeDoubt(node: ts.CallExpression): InitializerDoubt | undefined {
    if (!names.isFreeze(node.expression)) return InitializerDoubt.expression
    const callee = unwrap(node.expression)
    if (ts.isIdentifier(callee) && !isReady(callee)) return InitializerDoubt.loading
    const [argument] = node.arguments
    if (!argument || node.arguments.length !== 1) return InitializerDoubt.argument
    const value = unwrap(argument)
    if (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value))
      return doubt(value)
    // Freezing a typed array throws, so a value from elsewhere is not enough.
    return InitializerDoubt.argument
  }

  /** Why evaluating an expression might throw or be noticed, if it might. */
  function doubt(expression: ts.Expression): InitializerDoubt | undefined {
    const node = unwrap(expression)
    if (node.kind === ts.SyntaxKind.NullKeyword || ts.isBigIntLiteral(node)) return undefined
    if (ts.isPropertyAccessExpression(node))
      return replaced.has(node) ? undefined : InitializerDoubt.expression
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return undefined
    if (ts.isIdentifier(node)) return isReady(node) ? undefined : InitializerDoubt.loading
    if (ts.isObjectLiteralExpression(node)) return firstDoubt(node.properties, propertyDoubt)
    if (ts.isArrayLiteralExpression(node)) return firstDoubt(node.elements, doubt)
    if (ts.isCallExpression(node)) return freezeDoubt(node)
    if (constants.evaluate(node) === undefined) return InitializerDoubt.expression
    // Arithmetic on primitives. Only the operands can still be a problem.
    if (ts.isBinaryExpression(node)) return doubt(node.left) ?? doubt(node.right)
    return ts.isPrefixUnaryExpression(node) ? doubt(node.operand) : undefined
  }

  /**
   * The call has to be the whole initializer of one plain name. In `Object.freeze(a).run()` a
   * bundler applies the mark to `run`, and a pattern on the left could run a getter.
   */
  function markInitializer(declaration: ts.VariableDeclaration): void {
    if (!isModuleConst(declaration) || !ts.isIdentifier(declaration.name)) return
    const call = unwrap(declaration.initializer!)
    if (!ts.isCallExpression(call) || !names.isFreeze(call.expression)) return
    const reason = freezeDoubt(call)
    if (reason) {
      left.push(reason)
      return
    }
    const start = call.getStart(file)
    edits.push({ start, end: start, text: MARK })
  }

  for (const statement of file.statements)
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations) markInitializer(declaration)
  return { edits, left }
}
