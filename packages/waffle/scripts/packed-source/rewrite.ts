import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type ts from "typescript-api"
import { constantEdits, createConstants, type LeftUse } from "./constants.ts"
import { refuseObjectChanges } from "./global-object.ts"
import { createModuleGraph, refuseRequire } from "./modules.ts"
import { createNames } from "./names.ts"
import { applyEdits, openPackage } from "./program.ts"
import { removableEdits } from "./removable.ts"
import { findTables, TableDoubt } from "./tables.ts"

export interface RewriteReport {
  readonly files: number
  readonly tables: {
    readonly written: number
    readonly left: Readonly<Record<TableDoubt, readonly string[]>>
  }
  readonly constants: { readonly written: number; readonly left: readonly LeftUse[] }
  readonly initializers: {
    readonly marked: number
    readonly left: Readonly<Record<string, number>>
  }
}

/** How many times each reason occurs. */
export function count(reasons: readonly string[]): Record<string, number> {
  const totals: Record<string, number> = {}
  for (const reason of reasons) totals[reason] = (totals[reason] ?? 0) + 1
  return totals
}

/** Rewrites one package's TypeScript in place. The same source always gives the same bytes. */
export function rewritePackage(root: string, options: ts.CompilerOptions): RewriteReport {
  const source = openPackage(root, options)
  for (const file of source.files.concat(source.scripts)) {
    refuseObjectChanges(file, source.path(file))
    refuseRequire(file, source.path(file))
  }
  const names = createNames(source)
  const graph = createModuleGraph(source)
  const tables = findTables(source, names)
  const constants = createConstants(names, tables)

  let files = 0
  let written = 0
  let marked = 0
  const leftConstants: LeftUse[] = []
  const leftInitializers: string[] = []
  const outputs = source.rewritten.map((file) => {
    const path = source.path(file)
    const values = constantEdits(source, constants, graph, file)
    const marks = removableEdits(names, constants, graph, file, values.replaced)
    written += values.edits.length
    marked += marks.edits.length
    leftConstants.push(...values.left)
    leftInitializers.push(...marks.left)
    return {
      path,
      before: file.text,
      after: applyEdits(file.text, values.edits.concat(marks.edits), path),
    }
  })
  for (const { path, before, after } of outputs) {
    if (before === after) continue
    files++
    writeFileSync(join(root, path), after)
  }

  const all = Array.from(tables.values())
  const leftWith = (doubt: TableDoubt) =>
    all
      .filter((table) => constants.doubt(table) === doubt)
      .map((table) => `${source.path(table.declaration.getSourceFile())}: ${table.name}`)
  const left = {
    [TableDoubt.open]: leftWith(TableDoubt.open),
    [TableDoubt.shape]: leftWith(TableDoubt.shape),
  }
  const frozen = all.filter((table) => table.frozen).length
  return {
    files,
    tables: { written: frozen - left[TableDoubt.shape].length, left },
    constants: { written, left: leftConstants },
    initializers: { marked, left: count(leftInitializers) },
  }
}
