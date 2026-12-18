import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import ast from "typescript-api"

/**
 * Finds typed arrays and DataViews that follow the length of a growable buffer.
 *
 * JavaScriptCore counts references to such a buffer without a lock while its optimizing compiler
 * reads the view's length, and can free a buffer that is still in use: a crash in Bun and Safari.
 * So every view over guest memory or over a growable buffer of our own names its length, except
 * the views of private memory that core/memory-views.ts makes in engines that have not crashed.
 */

/** Buffers that a view may follow, with the reason. */
const allowedBuffers: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "core/memory-views.ts": {
    buffer: "A resizable private memory's, outside Bun: an explicit length is no safer for it.",
  },
  "proc/owner/lane.ts": {
    "area.lane": "The fixed 24-byte lane. Only the request body beside it grows.",
  },
}
const roots = ["memory", "core", "vfs", "proc", "browser", "group", "link", "interrupt", "runtime"]
const viewConstructor =
  /^(?:(?:Uint8|Uint8Clamped|Int8|Uint16|Int16|Uint32|Int32|BigInt64|BigUint64|Float32|Float64)Array|DataView)(?:Constructor)?$/
/**
 * The engine call that makes a guest memory's buffer growable, for every later view of it too. With
 * a private memory, JavaScriptCore can crash even under a view of explicit length.
 */
const CONVERSION = "toResizableBuffer"
/** Converts every shared memory, and private ones outside Bun. */
const converter = "core/memory-views.ts"
/** A guest memory: `memory`, `image.memory`, `this.memory()`. */
const guestMemory = /^(?:[\w.]*\.)?\w*[mM]emory!?(?:\(\))?!?$/
/** Its buffer through a function: `wasmMemoryBuffer(x)`, or the captured getter with `apply`. */
const readBuffer = /^(?:wasmMemoryBuffer\(|\w*[aA]pply\(\s*\w*[mM]emoryBuffer)/
/** What a file uses to make, grow or measure a growable buffer of its own. */
const growableBuffer =
  /\b(?:maxByteLength|createGrowableSharedArrayBuffer|sharedArrayBufferGrow|sharedArrayBufferMaxByteLength)\b/
const bufferName = /(?:buffer|body|region|lane|backing|area|sab)$/i
/** `new View(buffer, offset, length)`: with fewer arguments, the view has no length of its own. */
const EXPLICIT_LENGTH_ARGUMENTS = 3

export interface LengthFollowingView {
  readonly file: string
  readonly line: number
  readonly expression: string
}

/** What one file calls its guest memories, and the buffers of those. */
interface Names {
  readonly memories: Set<string>
  readonly buffers: Set<string>
}

/** The expression without casts, `!` and parentheses. */
function bare(node: ast.Expression): ast.Expression {
  if (
    ast.isAsExpression(node) ||
    ast.isNonNullExpression(node) ||
    ast.isParenthesizedExpression(node)
  )
    return bare(node.expression)
  return node
}

function isGuestMemory(node: ast.Expression, { memories }: Names): boolean {
  const text = bare(node).getText()
  return memories.has(text) || guestMemory.test(text)
}

function isGuestBuffer(node: ast.Expression, names: Names): boolean {
  const value = bare(node)
  if (names.buffers.has(value.getText()) || readBuffer.test(value.getText())) return true
  if (ast.isPropertyAccessExpression(value))
    return value.name.text === "buffer" && isGuestMemory(value.expression, names)
  // A helper of this file, as in `new Int32Array(buffer())`.
  return ast.isCallExpression(value) && names.buffers.has(value.expression.getText())
}

/** The values a declaration gives its name: what it starts as, or what its function returns. */
function values(node: ast.Node): ast.Expression[] {
  if (ast.isVariableDeclaration(node) && node.initializer) {
    const value = bare(node.initializer)
    return ast.isArrowFunction(value) || ast.isFunctionExpression(value) ? returned(value) : [value]
  }
  if (ast.isFunctionDeclaration(node)) return returned(node)
  const assigns =
    ast.isBinaryExpression(node) && node.operatorToken.kind === ast.SyntaxKind.EqualsToken
  return assigns ? [node.right] : []
}

function returned({ body }: ast.FunctionLikeDeclaration): ast.Expression[] {
  if (!body) return []
  if (!ast.isBlock(body)) return [body as ast.Expression]
  return body.statements.flatMap((statement) =>
    ast.isReturnStatement(statement) && statement.expression ? [statement.expression] : [],
  )
}

function declaredName(node: ast.Node): string | undefined {
  if (ast.isBinaryExpression(node)) return node.left.getText()
  const named = ast.isVariableDeclaration(node) || ast.isFunctionDeclaration(node)
  return named || ast.isParameter(node) ? node.name?.getText() : undefined
}

/**
 * Names hold for the whole file, whatever their scope. So a buffer that one function reads and
 * hands to another is found there too, if both call it the same.
 */
function guestNames(nodes: readonly ast.Node[]): Names {
  const names: Names = { memories: new Set(), buffers: new Set() }
  function learn(node: ast.Node): void {
    const name = declaredName(node)
    if (name === undefined) return
    const typed = ast.isVariableDeclaration(node) || ast.isParameter(node)
    if (typed && node.type?.getText() === "WebAssembly.Memory") names.memories.add(name)
    for (const value of values(node)) {
      if (isGuestMemory(value, names)) names.memories.add(name)
      if (isGuestBuffer(value, names)) names.buffers.add(name)
    }
  }
  // A name can come from one that is declared further down.
  for (let known = -1; known < names.memories.size + names.buffers.size;) {
    known = names.memories.size + names.buffers.size
    for (const node of nodes) learn(node)
  }
  return names
}

function followsGrowth(
  file: string,
  node: ast.NewExpression,
  names: Names,
  growable: boolean,
): boolean {
  const [target] = node.arguments ?? []
  if (!target || node.arguments!.length >= EXPLICIT_LENGTH_ARGUMENTS) return false
  if (!viewConstructor.test(node.expression.getText())) return false
  const source = target.getText()
  if (allowedBuffers[file]?.[source]) return false
  return isGuestBuffer(target, names) || (growable && bufferName.test(source))
}

function converts(file: string, node: ast.Node): boolean {
  if (file === converter) return false
  return (ast.isIdentifier(node) || ast.isStringLiteralLike(node)) && node.text === CONVERSION
}

function descendants(node: ast.Node): ast.Node[] {
  const found: ast.Node[] = []
  function visit(child: ast.Node): void {
    found.push(child)
    ast.forEachChild(child, visit)
  }
  visit(node)
  return found
}

export function lengthFollowingViews(file: string, text: string): LengthFollowingView[] {
  const growable = growableBuffer.test(text)
  if (!growable && !/\bnew\b/.test(text) && !text.includes(CONVERSION)) return []
  const source = ast.createSourceFile(file, text, ast.ScriptTarget.Latest, true)
  const nodes = descendants(source)
  const names = guestNames(nodes)
  return nodes
    .filter(
      (node) =>
        converts(file, node) ||
        (ast.isNewExpression(node) && followsGrowth(file, node, names, growable)),
    )
    .map((node) => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart())
      return { file, line: line + 1, expression: node.getText() }
    })
}

export function lengthFollowingViewFindings(root: string): LengthFollowingView[] {
  return roots.flatMap((directory) =>
    readdirSync(join(root, directory), { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts"))
      .flatMap((name) => {
        const path = join(root, directory, name)
        return lengthFollowingViews(
          relative(root, path).replaceAll("\\", "/"),
          readFileSync(path, "utf8"),
        )
      }),
  )
}

/** Allowed buffers that no longer have a view, so their entry can go. */
export function staleAllowedBuffers(root: string): string[] {
  return Object.entries(allowedBuffers).flatMap(([file, sources]) => {
    const text = readFileSync(join(root, file), "utf8")
    return Object.keys(sources)
      .filter((source) => !text.includes(`(${source})`))
      .map((source) => `${file}: ${source}`)
  })
}

export function lengthFollowingViewMessage(findings: readonly LengthFollowingView[]): string {
  return [
    "Views that follow a growable buffer's length:",
    ...findings.map(({ file, line, expression }) => `- ${file}:${line} ${expression}`),
    "JavaScriptCore can free the buffer while such a view is in use. Use one of these instead:",
    "- memoryViews(memory) from core/memory-views.ts, or wasmMemoryBytes(memory), for guest memory.",
    "- new View(buffer, offset, length) for a growable buffer, made again once it must reach",
    "  further, as PipePublicationRegistry.cellWords does.",
    "Only core/memory-views.ts calls toResizableBuffer(): in Bun a private memory must not be resized.",
  ].join("\n")
}

if (import.meta.main) {
  const findings = lengthFollowingViewFindings(join(import.meta.dir, "../.."))
  if (findings.length) throw new Error(lengthFollowingViewMessage(findings))
}
