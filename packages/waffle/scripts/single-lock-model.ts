import ts from "typescript-api"

/** The one in-memory Web Locks manager that unit tests and the simulator share. */
export const LOCK_MODEL = "tools/waffle-sim/origin/locks.ts"

/** Code that may hold a model of the browser. The runtime's own sources only use the real one. */
const modelSource = /^(?:tools|scripts|packages\/waffle\/(?:scripts|testing|tests|tooling))\//

/**
 * `path:line` of each Web Locks model in `sources`. A model decides who holds a lock, which shows
 * in one of two ways: it answers `query()` with a snapshot built from its own state, or it is a
 * class whose `request()` reads `ifAvailable`. Stubs that answer with a fixed snapshot and
 * wrappers around another manager are neither.
 */
export function lockModels(sources: ReadonlyMap<string, string>): string[] {
  return Array.from(sources).flatMap(([path, source]) => {
    if (!modelSource.test(path) || !mayHoldModel(source)) return []
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
    return modelLines(file).map((line) => `${path}:${line}`)
  })
}

/** Parsing every file would take seconds, so only those that name a model's parts are parsed. */
function mayHoldModel(source: string): boolean {
  if (!source.includes("request") && !source.includes("query")) return false
  return source.includes("ifAvailable") || /\bpending\b/.test(source)
}

function modelLines(file: ts.SourceFile): number[] {
  const lines = new Set<number>()
  const visit = (node: ts.Node): void => {
    if (isGrantingClass(node) || isLiveSnapshot(node))
      lines.add(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return Array.from(lines)
}

function isGrantingClass(node: ts.Node): boolean {
  if (!ts.isClassLike(node)) return false
  return node.members.some((member) => nameOf(member) === "request" && mentionsIfAvailable(member))
}

function mentionsIfAvailable(node: ts.Node): boolean {
  if (ts.isIdentifier(node) && node.text === "ifAvailable") return true
  return ts.forEachChild(node, (child) => mentionsIfAvailable(child) || undefined) ?? false
}

/** An object returned as `{ held, pending }` that is more than two empty lists. */
function isLiveSnapshot(node: ts.Node): boolean {
  if (!ts.isObjectLiteralExpression(node) || node.properties.length !== 2) return false
  const parts = node.properties.filter((part) => ["held", "pending"].includes(nameOf(part) ?? ""))
  return parts.length === 2 && isQueryAnswer(node) && !parts.every(isEmptyList)
}

/** The nearest named function around `node` is `query`. */
function isQueryAnswer(node: ts.Node): boolean {
  for (let owner: ts.Node | undefined = node.parent; owner; owner = owner.parent) {
    const name = nameOf(owner)
    if (name !== undefined) return name === "query"
  }
  return false
}

function isEmptyList(part: ts.ObjectLiteralElementLike): boolean {
  if (!ts.isPropertyAssignment(part)) return false
  return ts.isArrayLiteralExpression(part.initializer) && part.initializer.elements.length === 0
}

function nameOf(node: ts.Node): string | undefined {
  const name = (node as ts.NamedDeclaration).name
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined
}
