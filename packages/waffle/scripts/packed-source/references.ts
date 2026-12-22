import ts from "typescript-api"
import type { PackageProgram } from "./program.ts"
import { isModuleConst, unwrap } from "./syntax.ts"

/** Resolves names to the declaration they are bound to, never by how they are spelled. */
export interface References {
  symbol(node: ts.Identifier): ts.Symbol | undefined
  /** The `Object` function an expression is bound to, directly or through a `const` alias. */
  objectFunction(node: ts.Expression): string | undefined
}

export function createReferences({ checker, program }: PackageProgram): References {
  const known = new Map<ts.Symbol, string | undefined>()

  function symbol(node: ts.Identifier): ts.Symbol | undefined {
    const own =
      ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node)
    return own && own.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(own) : own
  }

  function isGlobalObject(node: ts.Expression): boolean {
    if (!ts.isIdentifier(node) || node.text !== "Object") return false
    const declaration = symbol(node)?.valueDeclaration
    return (
      declaration !== undefined && program.isSourceFileDefaultLibrary(declaration.getSourceFile())
    )
  }

  function aliasedFunction(node: ts.Identifier): string | undefined {
    const bound = symbol(node)
    if (!bound) return undefined
    if (known.has(bound)) return known.get(bound)
    known.set(bound, undefined)
    const declaration = bound.valueDeclaration
    const name =
      declaration && isModuleConst(declaration)
        ? objectFunction(declaration.initializer!)
        : undefined
    known.set(bound, name)
    return name
  }

  function objectFunction(node: ts.Expression): string | undefined {
    const target = unwrap(node)
    if (ts.isIdentifier(target)) return aliasedFunction(target)
    if (!ts.isPropertyAccessExpression(target) || !isGlobalObject(target.expression))
      return undefined
    return target.name.text
  }

  return { symbol, objectFunction }
}
