import type { Node } from "acorn"

/** The name a program calls in place of `import()`. No source may use it. */
export const IMPORT_SCRIPT = "__importScript"

/** Loads the code called `script`, and then runs `evaluate` once it is there. */
export type ImportScript = (script: string, evaluate: () => unknown) => Promise<unknown>

/** Every script is there already, as the bundler has it. */
export const importAtOnce: ImportScript = (_script, evaluate) => Promise.resolve().then(evaluate)

/** What the bundler calls the function that evaluates a module it inlined for an `import()`. */
const MODULE = /^(?:init|require)_(\w+)$/

interface Inlined {
  readonly script: string
  /** Where the whole call is in the text, and its callback. */
  readonly range: readonly [number, number]
  readonly callback: readonly [number, number]
}

type Tree = Partial<Record<string, unknown>> & Partial<Node>

function isTree(value: unknown): value is Tree {
  return typeof value === "object" && value !== null
}

function childrenOf(tree: Tree): readonly Tree[] {
  return Object.values(tree).flat().filter(isTree)
}

/** `Promise.resolve().then`, which starts what the bundler writes for an `import()`. */
function isResolvedThen(callee: unknown, text: string): boolean {
  if (!isTree(callee) || callee.type !== "MemberExpression") return false
  return text.slice(...(callee as Node).range!) === "Promise.resolve().then"
}

/** The bundler's callback evaluates the module first, and may then answer its exports. */
function moduleIn({ body }: Tree): string | undefined {
  if (!isTree(body)) return undefined
  const { expressions } = body
  const first = Array.isArray(expressions) ? (expressions as readonly Tree[])[0] : body
  if (first?.type !== "CallExpression" || !isTree(first.callee)) return undefined
  const { name } = first.callee
  return typeof name === "string" ? MODULE.exec(name)?.[1] : undefined
}

function inlinedImport(tree: Tree, text: string): Inlined | undefined {
  if (tree.type !== "CallExpression" || !isResolvedThen(tree.callee, text)) return undefined
  const [callback] = tree.arguments as readonly Tree[]
  if (callback?.type !== "ArrowFunctionExpression") return undefined
  const script = moduleIn(callback)
  if (script === undefined) return undefined
  return { script, range: (tree as Node).range!, callback: (callback as Node).range! }
}

function inlinedImports(tree: Tree, text: string): readonly Inlined[] {
  const found: Inlined[] = []
  const rest: Tree[] = [tree]
  while (rest.length > 0) {
    const next = rest.pop()!
    const inlined = inlinedImport(next, text)
    if (inlined) found.push(inlined)
    rest.push(...childrenOf(next))
  }
  return found.toSorted((a, b) => a.range[0] - b.range[0])
}

/**
 * Turn every `import()` that the bundler inlined back into a request, so that the world decides when
 * its code arrives. `tree` is what `text` parses to.
 */
export function requestScripts(text: string, tree: Node): string {
  const parts: string[] = []
  let at = 0
  for (const { script, range, callback } of inlinedImports(tree as Tree, text)) {
    const call = `${IMPORT_SCRIPT}(${JSON.stringify(script)}, ${text.slice(...callback)})`
    parts.push(text.slice(at, range[0]), call)
    at = range[1]
  }
  return parts.concat(text.slice(at)).join("")
}
