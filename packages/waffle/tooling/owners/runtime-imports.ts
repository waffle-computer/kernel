// The guest imports that each handler module answers, read from its source: the keys
// `"module.name"` of its import tables.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript-api"
import { packageRoot } from "./map.ts"

export interface RuntimeImportSite {
  readonly name: string
  readonly at: string
}

function moduleSites(path: string, module: string): RuntimeImportSite[] {
  const file = ts.createSourceFile(
    path,
    readFileSync(join(packageRoot, path), "utf8"),
    ts.ScriptTarget.ESNext,
    true,
  )
  const prefix = `${module}.`
  const sites: RuntimeImportSite[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name))
      if (node.name.text.startsWith(prefix))
        sites.push({ name: node.name.text.slice(prefix.length), at: path })
    ts.forEachChild(node, visit)
  }
  visit(file)
  return sites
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
