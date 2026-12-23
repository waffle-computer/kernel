import { expect, test } from "bun:test"
import { resolve } from "node:path"
import ts from "typescript-api"

// `field ??= import(…)` with no rejection handler keeps a failed load for the life of the page. This
// finds only that bare form. It cannot tell whether a handler clears the field: the tests of
// `memoizeLoad` and of each loader that has its own handler show that a failed load is retried.

const root = resolve(import.meta.dir, "..")
const SHIPPED = [
  "adapter",
  "browser",
  "core",
  "group",
  "interrupt",
  "kernel",
  "link",
  "memory",
  "preview",
  "proc",
  "programs",
  "store",
  "vfs",
]

/** Every shipped TypeScript file: the package's own top level and its shipped folders. */
function shippedFiles(): string[] {
  const nested = SHIPPED.flatMap((folder) =>
    Array.from(new Bun.Glob(`${folder}/**/*.ts`).scanSync(root)),
  )
  const top = Array.from(new Bun.Glob("*.ts").scanSync(root))
  return top.concat(nested).filter((file) => !/\.(test|d)\.ts$/.test(file))
}

function containsImport(node: ts.Node): boolean {
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return true
  if (ts.isFunctionLike(node)) return false
  return ts.forEachChild(node, containsImport) ?? false
}

/** Whether this promise chain has a rejection handler, whatever the handler does. */
function handlesRejection(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node)) return handlesRejection(node.expression)
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false
  const { name, expression } = node.expression
  if (name.text === "catch" || (name.text === "then" && node.arguments.length > 1)) return true
  return handlesRejection(expression)
}

function keptImports(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const kept: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken &&
      !ts.isAwaitExpression(node.right) &&
      containsImport(node.right) &&
      !handlesRejection(node.right)
    )
      kept.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return kept
}

test("the check finds a bare kept import and accepts one with a rejection handler", () => {
  const kept = 'let a; a ??= import("./x.js")\na ??= import("./x.js").then((x) => x.y)'
  expect(keptImports("kept.ts", kept)).toEqual(["kept.ts:1", "kept.ts:2"])
  const cleared = [
    'a ??= await import("./x.js")',
    'a ??= import("./x.js").catch(clear)',
    'a ??= import("./x.js").then(use, clear)',
    'a ??= memoizeLoad(() => import("./x.js"))',
  ].join("\n")
  expect(keptImports("cleared.ts", cleared)).toEqual([])
})

test("no shipped module keeps an import without a rejection handler", async () => {
  const files = shippedFiles()
  expect(files.length).toBeGreaterThan(100)
  const kept = await Promise.all(
    files.map(async (file) => keptImports(file, await Bun.file(resolve(root, file)).text())),
  )
  expect(kept.flat()).toEqual([])
})
