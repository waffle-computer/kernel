import ts from "typescript-api"
import type { ModuleGraph } from "./modules.ts"
import type { PackageProgram, TextEdit } from "./program.ts"
import type { References } from "./references.ts"
import { isModuleConst, isWritten, unwrap } from "./syntax.ts"
import type { Table } from "./tables.ts"

/** Why a use of a table member keeps reading the table. */
export const UseDoubt = {
  table: "the table can still change",
  member: "the member has no constant value",
  effectful: "loading the table's module has an effect",
  type: "the member's type is not the value's own type",
  statement: "it starts a statement, where a parenthesis would join the line above",
  position: "the syntax needs a name there",
} as const
export type UseDoubt = (typeof UseDoubt)[keyof typeof UseDoubt]

type Constant = string | number | bigint | boolean

const ARITHMETIC: Partial<Record<ts.SyntaxKind, (left: number, right: number) => number>> = {
  [ts.SyntaxKind.PlusToken]: (left, right) => left + right,
  [ts.SyntaxKind.MinusToken]: (left, right) => left - right,
  [ts.SyntaxKind.AsteriskToken]: (left, right) => left * right,
  [ts.SyntaxKind.SlashToken]: (left, right) => left / right,
  [ts.SyntaxKind.PercentToken]: (left, right) => left % right,
  [ts.SyntaxKind.AsteriskAsteriskToken]: (left, right) => left ** right,
  [ts.SyntaxKind.LessThanLessThanToken]: (left, right) => left << right,
  [ts.SyntaxKind.GreaterThanGreaterThanToken]: (left, right) => left >> right,
  [ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken]: (left, right) => left >>> right,
  [ts.SyntaxKind.AmpersandToken]: (left, right) => left & right,
  [ts.SyntaxKind.BarToken]: (left, right) => left | right,
  [ts.SyntaxKind.CaretToken]: (left, right) => left ^ right,
}
const UNARY: Partial<Record<ts.SyntaxKind, (value: number) => number>> = {
  [ts.SyntaxKind.MinusToken]: (value) => -value,
  [ts.SyntaxKind.PlusToken]: (value) => value,
  [ts.SyntaxKind.TildeToken]: (value) => ~value,
}

export interface Constants {
  /** The primitive an expression always has, worked out from initializers and never from types. */
  evaluate(node: ts.Expression): Constant | undefined
  /** The table member a property access reads, if its object is a table by binding. */
  member(node: ts.PropertyAccessExpression): { table: Table; name: string } | undefined
}

export function createConstants(
  references: References,
  tables: ReadonlyMap<ts.Declaration, Table>,
): Constants {
  const known = new Map<ts.Node, Constant | undefined>()

  function member(node: ts.PropertyAccessExpression) {
    const object = unwrap(node.expression)
    // A table reached through a field or parameter depends on what that holds, whatever its type.
    if (node.questionDotToken || !ts.isIdentifier(object)) return undefined
    const declaration = references.symbol(object)?.valueDeclaration
    const table = declaration && tables.get(declaration)
    return table && { table, name: node.name.text }
  }

  function memberValue(node: ts.PropertyAccessExpression): Constant | undefined {
    const read = member(node)
    const initializer = read && !read.table.doubt && read.table.members.get(read.name)
    return initializer ? evaluate(initializer) : undefined
  }

  function boundValue(node: ts.Identifier): Constant | undefined {
    const declaration = references.symbol(node)?.valueDeclaration
    return declaration && isModuleConst(declaration)
      ? evaluate(declaration.initializer!)
      : undefined
  }

  function binaryValue(node: ts.BinaryExpression): Constant | undefined {
    const left = evaluate(node.left)
    const right = evaluate(node.right)
    if (typeof left !== "number" || typeof right !== "number") return undefined
    return ARITHMETIC[node.operatorToken.kind]?.(left, right)
  }

  function compute(node: ts.Expression): Constant | undefined {
    if (ts.isNumericLiteral(node)) return Number(node.text)
    if (ts.isBigIntLiteral(node)) return BigInt(node.text.slice(0, -1))
    if (ts.isStringLiteralLike(node)) return node.text
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false
    if (ts.isPropertyAccessExpression(node)) return memberValue(node)
    if (ts.isIdentifier(node)) return boundValue(node)
    if (ts.isBinaryExpression(node)) return binaryValue(node)
    if (!ts.isPrefixUnaryExpression(node)) return undefined
    const operand = evaluate(node.operand)
    if (typeof operand === "bigint" && node.operator === ts.SyntaxKind.MinusToken) return -operand
    return typeof operand === "number" ? UNARY[node.operator]?.(operand) : undefined
  }

  function evaluate(expression: ts.Expression): Constant | undefined {
    const node = unwrap(expression)
    if (known.has(node)) return known.get(node)
    // A value that depends on itself has none.
    known.set(node, undefined)
    const value = compute(node)
    known.set(node, value)
    return value
  }

  return { evaluate, member }
}

/** TypeScript that has the value and exactly the type the member had. */
function literalText(checker: ts.TypeChecker, access: ts.Expression, value: Constant) {
  const text = typeof value === "bigint" ? `${value}n` : JSON.stringify(value)
  if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0)))
    return undefined
  const type = checker.getTypeAtLocation(access)
  const isOwnType =
    checker.typeToString(type) === text || (type.isLiteral() && type.value === value)
  if (isOwnType) return `(${text} as const)`
  const wide = typeof value
  return checker.typeToString(type) === wide ? `(${text} as ${wide})` : undefined
}

function startsStatement(node: ts.Node): boolean {
  const start = node.getStart()
  let current = node
  while (!ts.isExpressionStatement(current)) {
    if (!current.parent || current.parent.getStart() !== start) return false
    current = current.parent
  }
  return true
}

const needsName = (node: ts.Node): boolean =>
  ts.isEnumMember(node.parent) ||
  ts.isExpressionWithTypeArguments(node.parent) ||
  ts.isExportAssignment(node.parent)

export interface LeftUse {
  readonly file: string
  readonly name: string
  readonly reason: UseDoubt
}

/** Replaces each read of a proven constant with its value. */
export function constantEdits(
  packageProgram: PackageProgram,
  constants: Constants,
  graph: ModuleGraph,
  file: ts.SourceFile,
): { edits: TextEdit[]; left: LeftUse[] } {
  const { checker, path } = packageProgram
  const edits: TextEdit[] = []
  const left: LeftUse[] = []

  function importedFrom(node: ts.PropertyAccessExpression, table: Table): ts.SourceFile {
    const object = unwrap(node.expression)
    const importing = checker
      .getSymbolAtLocation(object)
      ?.declarations?.find((declaration) => ts.isImportSpecifier(declaration))
    const statement = importing?.parent.parent.parent as ts.ImportDeclaration | undefined
    return (statement && graph.imported(statement)) ?? table.declaration.getSourceFile()
  }

  function replacement(node: ts.PropertyAccessExpression, table: Table): string | UseDoubt {
    if (table.doubt) return UseDoubt.table
    const value = constants.evaluate(node)
    if (value === undefined) return UseDoubt.member
    // Compilers drop an import nothing reads, and the module's effects would go with it.
    if (graph.hasEffects(importedFrom(node, table))) return UseDoubt.effectful
    if (needsName(node)) return UseDoubt.position
    if (startsStatement(node)) return UseDoubt.statement
    return literalText(checker, node, value) ?? UseDoubt.type
  }

  function visitRead(node: ts.PropertyAccessExpression, table: Table): void {
    const text = replacement(node, table)
    const start = node.getStart(file)
    if (!text.startsWith("(")) {
      const name = `${table.name}.${node.name.text}`
      left.push({ file: path(file), name, reason: text as UseDoubt })
      return
    }
    const lines = "\n".repeat(file.text.slice(start, node.end).split("\n").length - 1)
    edits.push({ start, end: node.end, text: `${text.slice(0, -1)}${lines})` })
  }

  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node)) return
    const read = ts.isPropertyAccessExpression(node) ? constants.member(node) : undefined
    if (read && !isWritten(node as ts.PropertyAccessExpression))
      return visitRead(node as ts.PropertyAccessExpression, read.table)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return { edits, left }
}
