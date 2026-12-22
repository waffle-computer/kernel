import ts from "typescript-api"
import type { ModuleGraph } from "./modules.ts"
import type { Names } from "./names.ts"
import { lineEndings, type PackageProgram, type TextEdit } from "./program.ts"
import { isModuleConst, isWritten, unwrap, wrapped } from "./syntax.ts"
import { type Table, TableDoubt } from "./tables.ts"

/** Why a use of a table member keeps reading the table. */
export const UseDoubt = {
  table: "the table is not frozen, or holds more than constants",
  member: "the table has no such member",
  effectful: "loading the table's module has an effect",
  type: "the member's type is not the value's own type",
  statement: "it starts a statement, where a parenthesis would join the line above",
  position: "it is not in one of the places where a value always means the same as the read",
  file: "a bundler would take the string for a file to load",
  sign: "a negative number cannot follow `-` or be the left operand of `**`",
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
  /** Why a table that is frozen or holds only constants is still read, if it is. */
  doubt(table: Table): TableDoubt | undefined
}

/** Setting this name changes the object's prototype and adds no property. */
const PROTOTYPE_KEY = "__proto__"

function plainName(property: ts.ObjectLiteralElementLike): string | undefined {
  const { name } = property
  if (!name) return undefined
  if (!ts.isIdentifier(name) && !ts.isStringLiteralLike(name) && !ts.isNumericLiteral(name))
    return undefined
  return name.text === PROTOTYPE_KEY ? undefined : name.text
}

/**
 * Works out constant values. A read that would run before its table exists throws when it is left
 * in place; writing the value in turns that crash into the value the source meant, which is fine.
 */
export function createConstants(
  names: Names,
  tables: ReadonlyMap<ts.Declaration, Table>,
): Constants {
  const known = new Map<ts.Node, Constant | undefined>()
  const settled = new Map<Table, ReadonlyMap<string, Constant> | undefined>()

  function tableNamed(node: ts.Expression): Table | undefined {
    const object = unwrap(node)
    // A table reached through a field or parameter depends on what that holds, whatever its type.
    if (!ts.isIdentifier(object)) return undefined
    const declaration = names.declaration(object)
    return declaration && tables.get(declaration)
  }

  function member(node: ts.PropertyAccessExpression) {
    const table = node.questionDotToken ? undefined : tableNamed(node.expression)
    return table && { table, name: node.name.text }
  }

  function propertyValues(
    property: ts.ObjectLiteralElementLike,
  ): Iterable<readonly [string, Constant]> | undefined {
    if (ts.isSpreadAssignment(property)) {
      const table = tableNamed(property.expression)
      return table && values(table)
    }
    const name = plainName(property)
    if (name === undefined) return undefined
    if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property))
      return undefined
    const value = evaluate(ts.isPropertyAssignment(property) ? property.initializer : property.name)
    return value === undefined ? undefined : [[name, value]]
  }

  function readLiteral({ literal }: Table): ReadonlyMap<string, Constant> | undefined {
    const found = new Map<string, Constant>()
    for (const property of literal.properties) {
      const entries = propertyValues(property)
      if (!entries) return undefined
      for (const [name, value] of entries) found.set(name, value)
    }
    return found
  }

  /** Every member's value when the table is created, if its literal holds only constants. */
  function initialValues(table: Table): ReadonlyMap<string, Constant> | undefined {
    if (settled.has(table)) return settled.get(table)
    // A table that is built from itself has no values.
    settled.set(table, undefined)
    const found = readLiteral(table)
    settled.set(table, found)
    return found
  }

  /** Every member's value for good. Only a frozen table keeps the values it was created with. */
  const values = (table: Table) => (table.frozen ? initialValues(table) : undefined)

  function doubt(table: Table): TableDoubt | undefined {
    const initial = initialValues(table)
    if (table.frozen) return initial ? undefined : TableDoubt.shape
    return initial && initial.size > 0 ? TableDoubt.open : undefined
  }

  function memberValue(node: ts.PropertyAccessExpression): Constant | undefined {
    const read = member(node)
    return read && values(read.table)?.get(read.name)
  }

  function boundValue(node: ts.Identifier): Constant | undefined {
    const declaration = names.declaration(node)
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

  return { evaluate, member, doubt }
}

/** JSON leaves U+2028 and U+2029 as they are, and the parser counts both as line endings. */
const quoted = (value: string | number | boolean): string =>
  JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029")

/** TypeScript that has the value and exactly the type the member had. */
function literalText(checker: ts.TypeChecker, access: ts.Expression, value: Constant) {
  const text = typeof value === "bigint" ? `${value}n` : quoted(value)
  if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0)))
    return undefined
  const type = checker.getTypeAtLocation(access)
  // An enum member's type is not the type of its value.
  if (type.flags & ts.TypeFlags.EnumLike) return undefined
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

/** Syntax that only uses the value of an expression directly inside it. */
const VALUE_PARENTS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.BinaryExpression,
  ts.SyntaxKind.BindingElement,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.Parameter,
  ts.SyntaxKind.PrefixUnaryExpression,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.ReturnStatement,
  ts.SyntaxKind.TemplateSpan,
  ts.SyntaxKind.VariableDeclaration,
])

/** Whether a value can stand here with the same meaning. Any syntax not listed says no. */
function takesValue(node: ts.Expression): boolean {
  const value = wrapped(node)
  const { parent } = value
  // A class member needs a name in its brackets for its type to have the member.
  if (ts.isComputedPropertyName(parent)) return ts.isPropertyAssignment(parent.parent)
  if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return parent.expression !== value
  if (ts.isConditionalExpression(parent)) return parent.condition !== value
  if (ts.isElementAccessExpression(parent)) return parent.argumentExpression === value
  return VALUE_PARENTS.has(parent.kind)
}

/** An enum member with a literal initializer has another type than one that is worked out. */
const isInEnum = (node: ts.Node): boolean => ts.findAncestor(node, ts.isEnumMember) !== undefined

/**
 * Whether a string might name a file for a bundler, as in `import(T.a)` or
 * `new URL(T.a, import.meta.url)`. Bundlers follow a literal there and leave a read alone.
 */
function mayNameFile(node: ts.Node): boolean {
  for (let current = node.parent; !ts.isStatement(current); current = current.parent) {
    const isCall = ts.isCallExpression(current) || ts.isNewExpression(current)
    if (isCall && /\b(import|require)\b/.test(current.getText())) return true
  }
  return false
}

const isNegative = (value: Constant): boolean =>
  (typeof value === "number" || typeof value === "bigint") && value < 0

function refusesSign(node: ts.Expression): boolean {
  const operand = wrapped(node)
  const { parent } = operand
  // TypeScript drops the parentheses with the type, which leaves `--4` and `-4 ** 2`.
  if (ts.isPrefixUnaryExpression(parent)) return parent.operator === ts.SyntaxKind.MinusToken
  return (
    ts.isBinaryExpression(parent) &&
    parent.left === operand &&
    parent.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskToken
  )
}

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
): { edits: TextEdit[]; replaced: ReadonlySet<ts.Node>; left: LeftUse[] } {
  const { checker, path } = packageProgram
  const edits: TextEdit[] = []
  const replaced = new Set<ts.Node>()
  const left: LeftUse[] = []

  function replacement(node: ts.PropertyAccessExpression, table: Table): string | UseDoubt {
    if (!table.frozen || constants.doubt(table)) return UseDoubt.table
    const value = constants.evaluate(node)
    if (value === undefined) return UseDoubt.member
    // Compilers drop an import nothing reads, and the effects of every module it loads go too.
    if (graph.importedFrom(unwrap(node.expression))?.hasEffects) return UseDoubt.effectful
    if (!takesValue(node) || isInEnum(node)) return UseDoubt.position
    if (typeof value === "string" && mayNameFile(node)) return UseDoubt.file
    if (isNegative(value) && refusesSign(node)) return UseDoubt.sign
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
    const lines = lineEndings(file.text.slice(start, node.end)).join("")
    replaced.add(node)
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
  return { edits, replaced, left }
}
