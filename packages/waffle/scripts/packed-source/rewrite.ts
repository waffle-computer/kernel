import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type ts from "typescript-api"
import { type CheckedOperands, keptNames } from "./classes.ts"
import { constantEdits, createConstants, type LeftUse } from "./constants.ts"
import { createModuleGraph } from "./modules.ts"
import { privateNames, refuseShortNames } from "./private-names.ts"
import { applyEdits, openPackage } from "./program.ts"
import { createReferences } from "./references.ts"
import { removableEdits } from "./removable.ts"
import { findTables, TableDoubt } from "./tables.ts"

export interface RewriteReport {
  readonly files: number
  readonly tables: { readonly proven: number; readonly left: Readonly<Record<string, string[]>> }
  readonly constants: { readonly written: number; readonly left: readonly LeftUse[] }
  readonly initializers: {
    readonly marked: number
    readonly left: Readonly<Record<string, number>>
  }
  readonly names: { readonly shortened: number; readonly left: Readonly<Record<string, number>> }
  /** Original private names by file and short name. */
  readonly nameTable: Readonly<Record<string, Readonly<Record<string, string>>>>
}

/** How many times each reason occurs. */
export function count(reasons: readonly string[]): Record<string, number> {
  const totals: Record<string, number> = {}
  for (const reason of reasons) totals[reason] = (totals[reason] ?? 0) + 1
  return totals
}

/** Rewrites one package's TypeScript in place. The same source always gives the same bytes. */
export function rewritePackage(
  root: string,
  options: ts.CompilerOptions,
  checked: CheckedOperands,
): RewriteReport {
  const source = openPackage(root, options)
  for (const file of source.files) refuseShortNames(file, source.path(file))
  const references = createReferences(source)
  const graph = createModuleGraph(source)
  const tables = findTables(source, references)
  const constants = createConstants(references, tables)
  const kept = keptNames(source, references, checked)

  let files = 0
  let written = 0
  let marked = 0
  const leftConstants: LeftUse[] = []
  const leftInitializers: string[] = []
  const leftNames: string[] = []
  const nameTable: Record<string, Readonly<Record<string, string>>> = {}
  const outputs = source.rewritten.map((file) => {
    const path = source.path(file)
    const values = constantEdits(source, constants, graph, file)
    const marks = removableEdits(source, references, constants, graph, file, values.replaced)
    const names = privateNames(file, kept)
    written += values.edits.length
    marked += marks.edits.length
    leftConstants.push(...values.left)
    leftInitializers.push(...marks.left)
    leftNames.push(...names.left)
    if (Object.keys(names.names).length > 0) nameTable[path] = names.names
    const edits = values.edits.concat(marks.edits, names.edits)
    return { path, before: file.text, after: applyEdits(file.text, edits, path) }
  })
  for (const { path, before, after } of outputs) {
    if (before === after) continue
    files++
    writeFileSync(join(root, path), after)
  }

  const changeable = Array.from(tables.values()).filter((table) => constants.doubt(table))
  const leftWith = (doubt: TableDoubt) =>
    changeable
      .filter((table) => constants.doubt(table) === doubt)
      .map((table) => `${source.path(table.declaration.getSourceFile())}: ${table.name}`)
  const leftTables = Object.values(TableDoubt)
    .map((doubt) => [doubt, leftWith(doubt)] as const)
    .filter(([, names]) => names.length > 0)
  const shortened = Object.values(nameTable).reduce((sum, it) => sum + Object.keys(it).length, 0)
  return {
    files,
    tables: {
      proven: tables.size - changeable.length,
      left: Object.fromEntries(leftTables),
    },
    constants: { written, left: leftConstants },
    initializers: { marked, left: count(leftInitializers) },
    names: { shortened, left: count(leftNames) },
    nameTable,
  }
}
