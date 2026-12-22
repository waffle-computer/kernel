import ts from "typescript-api"
import { namespaceUses } from "./namespaces.ts"
import type { PackageProgram } from "./program.ts"
import type { References } from "./references.ts"
import { isModuleConst, isWritten, unwrap, wrapped } from "./syntax.ts"

/** Why a constant table can still change, so its values are read when the program runs. */
export const TableDoubt = {
  exported: "an application can import it and it is not frozen",
  opaque: "its module is loaded as a value the analysis cannot follow and it is not frozen",
  escapes: "it is passed or stored somewhere and it is not frozen",
  written: "a property of it is assigned and it is not frozen",
  unresolved: "a name could refer to it but does not resolve, and it is not frozen",
} as const
export type TableDoubt = (typeof TableDoubt)[keyof typeof TableDoubt]

/** A module-level `const` whose initializer is an object literal. */
export interface Table {
  readonly name: string
  readonly declaration: ts.VariableDeclaration
  /** Members whose own initializer decides their value. A later spread or computed key may not. */
  readonly members: ReadonlyMap<string, ts.Expression>
  readonly frozen: boolean
  /** Why the object can still change. Always absent when it is frozen. */
  readonly doubt?: TableDoubt
}

const PROTOTYPE_KEY = "__proto__"
/** `Object` functions that read an object and keep no reference to it. */
const READERS: ReadonlySet<string> = new Set(["entries", "hasOwn", "keys", "values"])

function memberName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
    return name.text
  return undefined
}

function settledMembers(literal: ts.ObjectLiteralExpression): Map<string, ts.Expression> {
  const members = new Map<string, ts.Expression>()
  for (const property of literal.properties) {
    const name = property.name && memberName(property.name)
    if (name === undefined) {
      members.clear()
      continue
    }
    members.delete(name)
    if (name === PROTOTYPE_KEY) continue
    if (ts.isPropertyAssignment(property)) members.set(name, property.initializer)
    if (ts.isShorthandPropertyAssignment(property)) members.set(name, property.name)
  }
  return members
}

/** The object a table is built from, and whether the initializer freezes it. */
function tableLiteral(
  initializer: ts.Expression,
  references: References,
): { literal: ts.ObjectLiteralExpression; frozen: boolean } | undefined {
  const value = unwrap(initializer)
  if (ts.isObjectLiteralExpression(value)) return { literal: value, frozen: false }
  if (!ts.isCallExpression(value) || value.arguments.length !== 1) return undefined
  if (references.objectFunction(value.expression) !== "freeze") return undefined
  const literal = unwrap(value.arguments[0]!)
  return ts.isObjectLiteralExpression(literal) ? { literal, frozen: true } : undefined
}

type Candidate = { -readonly [K in keyof Table]: Table[K] }

function collectCandidates(
  { rewritten }: PackageProgram,
  references: References,
): Map<ts.Declaration, Candidate> {
  const found = new Map<ts.Declaration, Candidate>()
  for (const statement of rewritten.flatMap((file) => Array.from(file.statements))) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!isModuleConst(declaration) || !ts.isIdentifier(declaration.name)) continue
      const built = tableLiteral(declaration.initializer!, references)
      if (!built) continue
      const members = settledMembers(built.literal)
      const name = declaration.name.text
      found.set(declaration, { name, declaration, members, frozen: built.frozen })
    }
  }
  return found
}

function isMemberRead(access: ts.Expression, member: ts.Expression | undefined): boolean {
  const { parent } = wrapped(access)
  const called =
    (ts.isCallExpression(parent) && parent.expression === wrapped(access)) ||
    ts.isTaggedTemplateExpression(parent)
  // Calling a member hands it the table as `this`, unless it is an arrow function.
  return !called || (member !== undefined && ts.isArrowFunction(unwrap(member)))
}

/** Reads a table through a binding pattern copy the named values and nothing else. */
function isDestructured(node: ts.Expression): boolean {
  const { parent } = node
  if (ts.isVariableDeclaration(parent))
    return parent.initializer === node && ts.isObjectBindingPattern(parent.name)
  return false
}

function isReaderArgument(node: ts.Expression, references: References): boolean {
  const { parent } = node
  if (!ts.isCallExpression(parent) || !parent.arguments.includes(node)) return false
  const name = references.objectFunction(parent.expression)
  return name !== undefined && READERS.has(name)
}

/** What one use of a table's name says about whether the object can change. */
function useDoubt(
  use: ts.Expression,
  table: Table,
  references: References,
): TableDoubt | undefined {
  const node = wrapped(use)
  const { parent } = node
  const reads =
    (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
    parent.expression === node
  if (reads) {
    if (isWritten(parent)) return TableDoubt.written
    const member = ts.isPropertyAccessExpression(parent)
      ? table.members.get(parent.name.text)
      : undefined
    return isMemberRead(parent, member) ? undefined : TableDoubt.escapes
  }
  if (ts.isTypeOfExpression(parent) || ts.isSpreadAssignment(parent)) return undefined
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InKeyword)
    return undefined
  if (isDestructured(node) || isReaderArgument(node, references)) return undefined
  return TableDoubt.escapes
}

/** Names in types, imports and exports never touch the object when the program runs. */
function isInert(node: ts.Identifier): boolean {
  const { parent } = node
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return true
  if (ts.isTypeAliasDeclaration(parent) || ts.isInterfaceDeclaration(parent)) return true
  if (ts.isVariableDeclaration(parent) && parent.name === node) return true
  return ts.isPartOfTypeNode(node) || isTypeQuery(node)
}

/** `typeof Table` in a type, which can also name a member: `typeof Table.A`. */
function isTypeQuery(node: ts.Node): boolean {
  let current = node
  while (ts.isIdentifier(current) || ts.isQualifiedName(current)) current = current.parent
  return ts.isTypeQueryNode(current)
}

/** `ns.Table` is a use of the table as much as `Table` is. */
function useExpression(node: ts.Identifier): ts.Expression {
  const { parent } = node
  return ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node
}

/** Records the first doubt each use raises. Frozen tables need no look at their uses. */
function followUses(
  packageProgram: PackageProgram,
  references: References,
  open: ReadonlyMap<ts.Declaration, Candidate>,
): void {
  const locals = new Set(Array.from(open.values(), (table) => table.name))
  const doubt = (table: Candidate, reason: TableDoubt | undefined) => {
    table.doubt ??= reason
  }
  const visitName = (node: ts.Identifier) => {
    if (!locals.has(node.text) || isInert(node)) return
    const symbol = references.symbol(node)
    if (!symbol) {
      for (const table of open.values())
        if (table.name === node.text) doubt(table, TableDoubt.unresolved)
      return
    }
    const table = symbol.valueDeclaration && open.get(symbol.valueDeclaration)
    if (table) doubt(table, useDoubt(useExpression(node), table, references))
  }
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) visitName(node)
    ts.forEachChild(node, visit)
  }
  for (const file of packageProgram.files) addRenamedImports(file, locals)
  for (const file of packageProgram.files) visit(file)
}

/** `import { Table as Other }` makes `Other` a name to look for. */
function addRenamedImports(file: ts.SourceFile, names: Set<string>): void {
  const visit = (node: ts.Node): void => {
    const renames =
      ts.isImportSpecifier(node) || ts.isExportSpecifier(node) || ts.isBindingElement(node)
    if (renames && node.propertyName && ts.isIdentifier(node.name)) names.add(node.name.text)
    ts.forEachChild(node, visit)
  }
  visit(file)
}

/** Declarations a module's exports lead to, through re-exports and exported namespaces. */
function exportedDeclarations(
  checker: ts.TypeChecker,
  modules: Iterable<ts.SourceFile>,
): Set<ts.Declaration> {
  const found = new Set<ts.Declaration>()
  const seen = new Set<ts.Symbol>()
  const queue = Array.from(modules, (file) => checker.getSymbolAtLocation(file)).filter(
    (symbol) => symbol !== undefined,
  )
  for (const module of queue) {
    if (seen.has(module)) continue
    seen.add(module)
    for (const exported of checker.getExportsOfModule(module)) {
      const alias = exported.flags & ts.SymbolFlags.Alias
      const target = alias ? checker.getAliasedSymbol(exported) : exported
      if (target.flags & ts.SymbolFlags.ValueModule) queue.push(target)
      if (target.valueDeclaration) found.add(target.valueDeclaration)
    }
  }
  return found
}

/** Finds every module-level table and proves which of them can never change. */
export function findTables(
  packageProgram: PackageProgram,
  references: References,
): ReadonlyMap<ts.Declaration, Table> {
  const tables = collectCandidates(packageProgram, references)
  const open = new Map(Array.from(tables).filter(([, table]) => !table.frozen))
  const { checker } = packageProgram
  const exported = exportedDeclarations(checker, packageProgram.entries)
  const namespaces = namespaceUses(packageProgram, references)
  const opaque = exportedDeclarations(checker, namespaces.opaque)
  for (const [declaration, table] of open) {
    if (exported.has(declaration)) table.doubt = TableDoubt.exported
    else if (opaque.has(declaration) || namespaces.rebound.has(declaration))
      table.doubt = TableDoubt.opaque
  }
  followUses(packageProgram, references, open)
  return tables
}
