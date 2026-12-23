// The guest imports that each handler module answers, read from its source: the keys
// `"module.name"` of its import tables, also those that are assigned or deleted later. A table
// that a module takes from another one counts only when the row names that one too.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript-api"
import { packageRoot } from "./map.ts"

export interface RuntimeImportSite {
  readonly name: string
  readonly at: string
}

/** `table["module.name"]`. */
function memberName(node: ts.Expression): string | undefined {
  if (!ts.isElementAccessExpression(node)) return undefined
  const { argumentExpression: name } = node
  return ts.isStringLiteralLike(name) ? name.text : undefined
}
/** The key that `node` gives a table: in a literal, or in an assignment later. */
function addedKey(node: ts.Node): string | undefined {
  if (ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node))
    return ts.isStringLiteral(node.name) ? node.name.text : undefined
  const isAssignment =
    ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
  return isAssignment ? memberName(node.left) : undefined
}

function moduleSites(path: string, module: string): RuntimeImportSite[] {
  const file = ts.createSourceFile(
    path,
    readFileSync(join(packageRoot, path), "utf8"),
    ts.ScriptTarget.ESNext,
    true,
  )
  const added: string[] = []
  const deleted = new Set<string | undefined>()
  const visit = (node: ts.Node): void => {
    const key = addedKey(node)
    if (key !== undefined) added.push(key)
    if (ts.isDeleteExpression(node)) deleted.add(memberName(node.expression))
    ts.forEachChild(node, visit)
  }
  visit(file)
  const prefix = `${module}.`
  return added
    .filter((key) => key.startsWith(prefix) && !deleted.has(key))
    .map((key) => ({ name: key.slice(prefix.length), at: path }))
}

/**
 * The imports of `module` that the handler modules answer. A module may answer a call of another
 * one in its place, so a name counts once per set, at the first module that has it. Two answers
 * in one module stay two.
 */
export function runtimeImportHandlers(
  handlers: readonly string[],
  module: string,
): RuntimeImportSite[] {
  const known = new Set<string>()
  return handlers.flatMap((path) => {
    const added = moduleSites(path, module).filter((site) => !known.has(site.name))
    for (const site of added) known.add(site.name)
    return added
  })
}
