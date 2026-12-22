import ts from "typescript-api"

/** Follows an export to what it names, unless a type-only import or export is on the way. */
function exportedValue(checker: ts.TypeChecker, exported: ts.Symbol): ts.Symbol | undefined {
  let current: ts.Symbol | undefined = exported
  while (current && current.flags & ts.SymbolFlags.Alias) {
    if (current.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration)) return undefined
    current = checker.getImmediateAliasedSymbol(current)
  }
  return current
}

/** Declarations whose values a module's exports lead to, through re-exports and namespaces. */
export function exportedDeclarations(
  checker: ts.TypeChecker,
  modules: Iterable<ts.SourceFile>,
): Set<ts.Declaration> {
  const found = new Set<ts.Declaration>()
  const queue = new Set<ts.Symbol>()
  for (const file of modules) {
    const module = checker.getSymbolAtLocation(file)
    if (module) queue.add(module)
  }
  for (const module of queue) {
    for (const exported of checker.getExportsOfModule(module)) {
      const target = exportedValue(checker, exported)
      if (!target) continue
      if (target.flags & ts.SymbolFlags.ValueModule) queue.add(target)
      if (target.valueDeclaration) found.add(target.valueDeclaration)
    }
  }
  return found
}
