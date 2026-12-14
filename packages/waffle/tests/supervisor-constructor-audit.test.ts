import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript-api"
import { packageFiles, packageRoot } from "../tooling/owners/map.ts"

const allowed = {
  ProcessSupervisor: [
    "browser/process-broker.ts",
    "tests/fixtures/process-cell-clone.ts",
    "tests/support/owned-supervisor.ts",
  ],
  ProcessRetirement: ["proc/supervisor.ts", "tests/staged-fifo.test.ts"],
}

function constructorName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression))
    return expression.argumentExpression.text
  if (ts.isParenthesizedExpression(expression)) return constructorName(expression.expression)
  return undefined
}

function constructors(source: ts.SourceFile): string[] {
  const aliases = new Map<string, string>()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const bindings = statement.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const spec of bindings.elements) {
      if (spec.propertyName) aliases.set(spec.name.text, spec.propertyName.text)
    }
  }

  const found: string[] = []
  function visit(node: ts.Node): void {
    if (ts.isNewExpression(node)) {
      const name = constructorName(node.expression)
      if (name) found.push(aliases.get(name) ?? name)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

test("only the broker and audited fixtures construct supervisors and retirement services", () => {
  const names = Object.keys(allowed)
  const sites = new Map<string, string[]>(names.map((name) => [name, []]))
  for (const file of packageFiles()) {
    if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue
    const text = readFileSync(resolve(packageRoot, file), "utf8")
    if (!text.includes("\\u") && !names.some((name) => text.includes(name))) continue
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext)
    for (const name of constructors(source)) sites.get(name)?.push(file)
  }
  for (const [name, expected] of Object.entries(allowed))
    expect(sites.get(name)?.toSorted(), name).toEqual(expected)
}, 60_000)
