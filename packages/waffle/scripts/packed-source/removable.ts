import ts from "typescript-api"
import type { Constants } from "./constants.ts"
import type { ModuleGraph } from "./modules.ts"
import type { PackageProgram, TextEdit } from "./program.ts"
import type { References } from "./references.ts"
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
 * Marks `Object.freeze` calls a bundler may drop when nothing uses the result. A call is marked
 * only when evaluating it, arguments included, cannot throw and changes nothing.
 */
export function removableEdits(
  { checker }: PackageProgram,
  references: References,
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
    const importing = checker
      .getSymbolAtLocation(node)
      ?.declarations?.find((declaration) => ts.isImportSpecifier(declaration))
    if (importing) {
      const module = graph.imported(importing.parent.parent.parent as ts.ImportDeclaration)
      return module !== undefined && graph.loadsBefore(module, file)
    }
    const declaration = references.symbol(node)?.valueDeclaration
    if (!declaration || declaration.getSourceFile() !== file) return false
    if (ts.isFunctionDeclaration(declaration)) return true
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
    return undefined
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
    if (references.objectFunction(node.expression) !== "freeze") return InitializerDoubt.expression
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

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) || ts.isTypeNode(node)) return
    if (ts.isCallExpression(node) && references.objectFunction(node.expression) === "freeze") {
      const reason = freezeDoubt(node)
      if (reason) left.push(reason)
      else {
        const start = node.getStart(file)
        edits.push({ start, end: start, text: MARK })
      }
    }
    ts.forEachChild(node, visit)
  }
  for (const statement of file.statements) if (ts.isVariableStatement(statement)) visit(statement)
  return { edits, left }
}
