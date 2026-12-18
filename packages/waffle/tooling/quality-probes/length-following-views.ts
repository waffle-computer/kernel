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

/** Views over a buffer that never grows, in files that also handle one that does. */
const fixedBuffers: Readonly<Record<string, Readonly<Record<string, string>>>> = {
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
/** A guest memory's whole buffer: `memory.buffer`, `image.memory.buffer`, `wasmMemoryBuffer(x)`. */
const guestMemory = /^wasmMemoryBuffer\(|(?:^|\.|\b\w*)[mM]emory!?\.buffer$/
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

function followsGrowth(file: string, node: ast.NewExpression, growable: boolean): boolean {
  const [target] = node.arguments ?? []
  if (!target || node.arguments!.length >= EXPLICIT_LENGTH_ARGUMENTS) return false
  if (!viewConstructor.test(node.expression.getText())) return false
  const source = target.getText()
  if (guestMemory.test(source)) return true
  return growable && bufferName.test(source) && !fixedBuffers[file]?.[source]
}

function converts(file: string, node: ast.Node): boolean {
  if (file === converter) return false
  return (ast.isIdentifier(node) || ast.isStringLiteralLike(node)) && node.text === CONVERSION
}

export function lengthFollowingViews(file: string, text: string): LengthFollowingView[] {
  const growable = growableBuffer.test(text)
  if (!growable && !/\bnew\b/.test(text) && !text.includes(CONVERSION)) return []
  const source = ast.createSourceFile(file, text, ast.ScriptTarget.Latest, true)
  const findings: LengthFollowingView[] = []
  function visit(node: ast.Node): void {
    if (
      converts(file, node) ||
      (ast.isNewExpression(node) && followsGrowth(file, node, growable))
    ) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart())
      findings.push({ file, line: line + 1, expression: node.getText() })
    }
    ast.forEachChild(node, visit)
  }
  visit(source)
  return findings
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

/** Approved fixed buffers that no longer have a view, so their entry can go. */
export function staleFixedBuffers(root: string): string[] {
  return Object.entries(fixedBuffers).flatMap(([file, sources]) => {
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
