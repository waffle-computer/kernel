import ts from "typescript-api"
import type { Names } from "./names.ts"
import type { PackageProgram } from "./program.ts"
import { isModuleConst, unwrap } from "./syntax.ts"

/** Why a table is read when the program runs. */
export const TableDoubt = {
  open: "it holds only constants but is not frozen, so it could change",
  shape: "it is frozen but holds more than plain names with constant values",
} as const
export type TableDoubt = (typeof TableDoubt)[keyof typeof TableDoubt]

/** A module-level `const` whose initializer is an object literal, or a frozen one. */
export interface Table {
  readonly name: string
  readonly declaration: ts.VariableDeclaration
  readonly literal: ts.ObjectLiteralExpression
  /** Whether the declaration itself freezes the literal, so nothing ever sees it unfrozen. */
  readonly frozen: boolean
}

function tableLiteral(
  initializer: ts.Expression,
  names: Names,
): Pick<Table, "literal" | "frozen"> | undefined {
  const value = unwrap(initializer)
  if (ts.isObjectLiteralExpression(value)) return { literal: value, frozen: false }
  if (!ts.isCallExpression(value) || value.arguments.length !== 1) return undefined
  if (!names.isFreeze(value.expression)) return undefined
  const literal = unwrap(value.arguments[0]!)
  return ts.isObjectLiteralExpression(literal) ? { literal, frozen: true } : undefined
}

/** Finds every module-level table in the files that are rewritten. */
export function findTables(
  { rewritten }: PackageProgram,
  names: Names,
): ReadonlyMap<ts.Declaration, Table> {
  const found = new Map<ts.Declaration, Table>()
  for (const statement of rewritten.flatMap((file) => Array.from(file.statements))) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!isModuleConst(declaration) || !ts.isIdentifier(declaration.name)) continue
      const built = tableLiteral(declaration.initializer!, names)
      if (built) found.set(declaration, { name: declaration.name.text, declaration, ...built })
    }
  }
  return found
}
