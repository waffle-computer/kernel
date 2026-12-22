import ts from "typescript-api"
import { isObjectFreeze } from "./global-object.ts"
import type { PackageProgram } from "./program.ts"
import { isModuleConst, unwrap } from "./syntax.ts"

/** Resolves names to the declaration they are bound to, never by how they are spelled. */
export interface Names {
  /** Where the value a name reads is declared, through any imports and re-exports. */
  declaration(node: ts.Identifier): ts.Declaration | undefined
  /** Whether a callee is `Object.freeze`, or a module's own `const` for it. */
  isFreeze(callee: ts.Expression): boolean
}

export function createNames({ checker }: PackageProgram): Names {
  function declaration(node: ts.Identifier): ts.Declaration | undefined {
    const own =
      ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node)
    const bound = own && own.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(own) : own
    return bound?.valueDeclaration
  }

  function isFreeze(callee: ts.Expression): boolean {
    const node = unwrap(callee)
    if (!ts.isIdentifier(node)) return isObjectFreeze(node)
    const alias = declaration(node)
    return alias !== undefined && isModuleConst(alias) && isObjectFreeze(alias.initializer!)
  }

  return { declaration, isFreeze }
}
