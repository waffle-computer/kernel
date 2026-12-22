import ts from "typescript-api"
import { exportedDeclarations } from "./exports.ts"
import { namespaceUses } from "./namespaces.ts"
import type { PackageProgram } from "./program.ts"
import { isMemberAccess, type References } from "./references.ts"
import { isModuleConst, isWritten, unwrap, wrapped } from "./syntax.ts"

/**
 * Finds constant tables. The transform knows one shape, a module-level object literal of plain
 * names, and two reasons it cannot change: every use reads one member, or `Object.freeze` froze
 * it. A table that is written or used in any other way keeps being read when the program runs.
 */

/** Why a table is read when the program runs. */
export const TableDoubt = {
  shape: "its initializer is not only plain names with constant values",
  exported: "an application can import it and it is not frozen",
  opaque: "its module is used as a value, not only as `module.name`, and it is not frozen",
  used: "a use of it is not a plain read of one member and it is not frozen",
  unresolved: "a name could refer to it but does not resolve, and it is not frozen",
} as const
export type TableDoubt = (typeof TableDoubt)[keyof typeof TableDoubt]

/** A module-level `const` whose initializer is an object literal. */
export interface Table {
  readonly name: string
  readonly declaration: ts.VariableDeclaration
  readonly literal: ts.ObjectLiteralExpression
  readonly frozen: boolean
  /** Why the object can still change. Always absent when it is frozen. */
  readonly doubt?: TableDoubt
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

function collectTables({ rewritten }: PackageProgram, references: References): Table[] {
  const found: Table[] = []
  for (const statement of rewritten.flatMap((file) => Array.from(file.statements))) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!isModuleConst(declaration) || !ts.isIdentifier(declaration.name)) continue
      const built = tableLiteral(declaration.initializer!, references)
      if (built) found.push({ name: declaration.name.text, declaration, ...built })
    }
  }
  return found
}

/** Finds every module-level table and why each one that is not frozen could still change. */
export function findTables(
  packageProgram: PackageProgram,
  references: References,
): ReadonlyMap<ts.Declaration, Table> {
  const { checker, entries } = packageProgram
  const tables = collectTables(packageProgram, references)
  const literals = new Set<ts.Node>(tables.map((table) => table.literal))
  const exported = exportedDeclarations(checker, entries)
  const namespaces = namespaceUses(packageProgram, references)
  const opaque = exportedDeclarations(checker, namespaces.opaque)

  function readsMember(use: ts.Expression): boolean {
    const node = wrapped(use)
    // Another table copies the values. Both hold only constants, so nothing else runs.
    if (ts.isSpreadAssignment(node.parent)) return literals.has(node.parent.parent)
    return isMemberAccess(node) && !isWritten(node.parent as ts.Expression)
  }

  function doubt({ declaration, frozen, name }: Table): TableDoubt | undefined {
    if (frozen) return undefined
    if (exported.has(declaration)) return TableDoubt.exported
    if (opaque.has(declaration) || namespaces.rebound.has(declaration)) return TableDoubt.opaque
    if (references.isUnresolved(name)) return TableDoubt.unresolved
    const bound = checker.getSymbolAtLocation(declaration.name)
    const plain = bound !== undefined && references.uses(bound).every(readsMember)
    return plain ? undefined : TableDoubt.used
  }

  return new Map(tables.map((table) => [table.declaration, { ...table, doubt: doubt(table) }]))
}
