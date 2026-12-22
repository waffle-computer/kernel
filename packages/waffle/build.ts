// Keep shared Node modules separate so imports in the same realm see the same state.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { buildNetwork, NETWORK_ASSETS } from "./tooling/build-network"
import { packageProgramTools, programToolSources } from "./tooling/program-tools-package"

const ASCII_LIMIT = 128
const NON_BREAKING_SPACE = 0x00a0
const BYTE_ORDER_MARK = 0xfeff
const UNICODE_WHITESPACE = /\s/
const HEX_RADIX = 16
const HEX_ESCAPE_DIGITS = 2
const UNICODE_ESCAPE_DIGITS = 4
const BRACED_ESCAPE_OVERHEAD = 2
const EMIT_BATCH_SIZE = 32
const MIN_REGEX_KEYWORD_LENGTH = 2
const MAX_REGEX_KEYWORD_LENGTH = 10
const PREVIEW1_WORKER_REL = join("browser", "preview1-worker.ts")
const FRAMEWORK_ENTRY_REL = join("testing", "page-runner", "framework.ts")
const FRAMEWORK_PAGE_REL = join("testing", "page-runner", "framework-page.ts")

const Char = {
  lineFeed: 10,
  doubleQuote: 34,
  singleQuote: 39,
  openParen: 40,
  closeParen: 41,
  asterisk: 42,
  comma: 44,
  dot: 46,
  slash: 47,
  semicolon: 59,
  openBracket: 91,
  backslash: 92,
  closeBracket: 93,
  backtick: 96,
  lowerU: 117,
  lowerX: 120,
  openBrace: 123,
} as const

const CharClass = {
  whitespace: 1 << 0,
  identStart: 1 << 1,
  identPart: 1 << 2,
  asciiAlpha: 1 << 3,
  hexDigit: 1 << 4,
  regexPrev: 1 << 5,
} as const

const SIMPLE_ESCAPES: Record<string, string> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "0": "\0",
}

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "new",
  "in",
  "of",
  "instanceof",
  "yield",
  "await",
])

const IMPORT_META_URL_PARTS = ["import", ".", "meta", ".", "url"] as const
const EMIT_DIRECTORIES = [
  "adapter",
  "core",
  "vfs",
  "proc",
  "interrupt",
  "browser",
  "group",
  "link",
  "memory",
  "programs",
  "preview",
  "runtime",
] as const
const EXPLICIT_FILES = [
  "index.ts",
  "runtime.ts",
  "workspaces.ts",
  "vite.ts",
  "support.ts",
  "testing/interrupt.ts",
  "testing/filesystem.ts",
  "testing/memory-disks.ts",
  "scripts/stack-names.ts",
] as const

function buildAsciiClassTable(): Uint8Array {
  const table = new Uint8Array(ASCII_LIMIT)
  const mark = (chars: string, flag: number) => {
    for (let index = 0; index < chars.length; index++) table[chars.charCodeAt(index)]! |= flag
  }
  const markRange = (from: string, to: string, flag: number) => {
    for (let code = from.charCodeAt(0); code <= to.charCodeAt(0); code++) table[code]! |= flag
  }
  mark(" \t\n\r\v\f", CharClass.whitespace)
  markRange("A", "Z", CharClass.identStart | CharClass.identPart | CharClass.asciiAlpha)
  markRange("a", "z", CharClass.identStart | CharClass.identPart | CharClass.asciiAlpha)
  mark("_$", CharClass.identStart | CharClass.identPart)
  markRange("0", "9", CharClass.identPart | CharClass.hexDigit)
  markRange("A", "F", CharClass.hexDigit)
  markRange("a", "f", CharClass.hexDigit)
  mark("([{,:;!?=+*%&|^~<>-", CharClass.regexPrev)
  return table
}

const ASCII_CLASS = buildAsciiClassTable()
const SHARED_IMPORT_SCANNER = new Bun.Transpiler({ loader: "ts" })

function hasAsciiClass(ch: number, flag: number): boolean {
  return ch < ASCII_LIMIT && (ASCII_CLASS[ch]! & flag) !== 0
}

function isWhitespace(code: string, index: number): boolean {
  const ch = code.charCodeAt(index)
  if (ch < ASCII_LIMIT) return (ASCII_CLASS[ch]! & CharClass.whitespace) !== 0
  if (ch === NON_BREAKING_SPACE || ch === BYTE_ORDER_MARK) return true
  return UNICODE_WHITESPACE.test(code[index] ?? "")
}

function isQuote(ch: number): boolean {
  return ch === Char.doubleQuote || ch === Char.singleQuote
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)
}

type StringLiteral = { start: number; end: number; value: string }

export interface RewriteNodeImportsOptions {
  readonly scanImports?: (code: string) => readonly { readonly path: string }[]
  readonly existsCache?: Map<string, boolean>
}

function isAllHex(source: string, start: number, end: number): boolean {
  if (end <= start || end > source.length) return false
  for (let index = start; index < end; index++) {
    if (!hasAsciiClass(source.charCodeAt(index), CharClass.hexDigit)) return false
  }
  return true
}

function decodeHexEscape(
  source: string,
  index: number,
): { value: string; length: number } | undefined {
  const ch = source.charCodeAt(index)
  if (ch === Char.lowerX) {
    const start = index + 1
    const end = start + HEX_ESCAPE_DIGITS
    if (!isAllHex(source, start, end)) return undefined
    return {
      value: String.fromCharCode(Number.parseInt(source.slice(start, end), HEX_RADIX)),
      length: HEX_ESCAPE_DIGITS,
    }
  }
  if (ch !== Char.lowerU) return undefined
  const braced = source.charCodeAt(index + 1) === Char.openBrace
  const start = braced ? index + 2 : index + 1
  const end = braced ? source.indexOf("}", start) : start + UNICODE_ESCAPE_DIGITS
  if (!isAllHex(source, start, end)) return undefined
  return {
    value: String.fromCodePoint(Number.parseInt(source.slice(start, end), HEX_RADIX)),
    length: braced ? end - start + BRACED_ESCAPE_OVERHEAD : UNICODE_ESCAPE_DIGITS,
  }
}

function decodeString(source: string, start: number, quoteCode: number): StringLiteral {
  const quote = quoteCode === Char.doubleQuote ? '"' : "'"
  const close = source.indexOf(quote, start + 1)
  if (close < 0) throw new SyntaxError(`Unterminated string literal at ${start}`)
  const slash = source.indexOf("\\", start + 1)
  if (slash < 0 || slash > close) {
    return { start, end: close + 1, value: source.slice(start + 1, close) }
  }
  return decodeEscapedString(source, start, quoteCode)
}

function decodeEscapedString(source: string, start: number, quoteCode: number): StringLiteral {
  let value = ""
  for (let index = start + 1; index < source.length; index++) {
    const ch = source.charCodeAt(index)
    if (ch === quoteCode) return { start, end: index + 1, value }
    if (ch !== Char.backslash) {
      value += source[index]!
      continue
    }
    const escaped = source[++index]
    if (escaped === undefined) break
    const simple = SIMPLE_ESCAPES[escaped]
    if (simple !== undefined) {
      value += simple
      continue
    }
    const hex = decodeHexEscape(source, index)
    value += hex?.value ?? escaped
    index += hex?.length ?? 0
  }
  throw new SyntaxError(`Unterminated string literal at ${start}`)
}

function skipComment(code: string, index: number): number {
  if (code.charCodeAt(index) !== Char.slash) return index
  const next = code.charCodeAt(index + 1)
  if (next === Char.slash) {
    const end = code.indexOf("\n", index + 2)
    return end < 0 ? code.length : end
  }
  if (next === Char.asterisk) {
    const end = code.indexOf("*/", index + 2)
    if (end < 0) throw new SyntaxError(`Unterminated comment at ${index}`)
    return end + 2
  }
  return index
}

function skipTemplate(code: string, index: number): number {
  for (let at = index + 1; at < code.length; at++) {
    const ch = code.charCodeAt(at)
    if (ch === Char.backslash) {
      at++
      continue
    }
    if (ch === Char.backtick) return at + 1
  }
  throw new SyntaxError(`Unterminated template literal at ${index}`)
}

function skipRegexClass(code: string, start: number): number {
  let at = start + 1
  while (at < code.length && code.charCodeAt(at) !== Char.closeBracket) {
    at += code.charCodeAt(at) === Char.backslash ? 2 : 1
  }
  return at
}

function skipRegex(code: string, index: number): number {
  for (let at = index + 1; at < code.length; at++) {
    const ch = code.charCodeAt(at)
    if (ch === Char.backslash) {
      at++
      continue
    }
    if (ch === Char.openBracket) {
      at = skipRegexClass(code, at)
      continue
    }
    if (ch === Char.slash) {
      at++
      while (at < code.length && hasAsciiClass(code.charCodeAt(at), CharClass.asciiAlpha)) at++
      return at
    }
    if (ch === Char.lineFeed) return index
  }
  return code.length
}

function trivia(code: string, index: number): number {
  for (;;) {
    while (index < code.length && isWhitespace(code, index)) index++
    const next = skipComment(code, index)
    if (next === index) return index
    index = next
  }
}

function identifierEnd(code: string, index: number): number {
  if (index >= code.length || !hasAsciiClass(code.charCodeAt(index), CharClass.identStart))
    return index
  let end = index + 1
  while (end < code.length && hasAsciiClass(code.charCodeAt(end), CharClass.identPart)) end++
  return end
}

function nextString(code: string, index: number): StringLiteral | undefined {
  index = trivia(code, index)
  const quote = code.charCodeAt(index)
  return isQuote(quote) ? decodeString(code, index, quote) : undefined
}

function fromSpecifier(code: string, at: number): StringLiteral | undefined {
  while (at < code.length && code.charCodeAt(at) !== Char.semicolon) {
    const ch = code.charCodeAt(at)
    if (isQuote(ch)) {
      at = decodeString(code, at, ch).end
      continue
    }
    const commentEnd = skipComment(code, at)
    if (commentEnd !== at) {
      at = commentEnd
      continue
    }
    const end = identifierEnd(code, at)
    if (end === at) {
      at++
      continue
    }
    const literal =
      end - at === 4 && code.startsWith("from", at) ? nextString(code, end) : undefined
    if (literal) return literal
    at = end
  }
  return undefined
}

function importMetaUrl(code: string, at: number): boolean {
  for (const part of IMPORT_META_URL_PARTS) {
    at = trivia(code, at)
    if (!code.startsWith(part, at)) return false
    at += part.length
  }
  at = trivia(code, at)
  if (code.charCodeAt(at) === Char.comma) at = trivia(code, at + 1)
  return code.charCodeAt(at) === Char.closeParen
}

function isPrecededByDot(code: string, index: number): boolean {
  let cursor = index - 1
  while (cursor >= 0 && isWhitespace(code, cursor)) cursor--
  return cursor >= 0 && code.charCodeAt(cursor) === Char.dot
}

function moduleUrlSpecifier(code: string, afterNew: number): StringLiteral | undefined {
  const nameStart = trivia(code, afterNew)
  const nameEnd = identifierEnd(code, nameStart)
  if (nameEnd - nameStart !== 3 || !code.startsWith("URL", nameStart)) return undefined
  const open = trivia(code, nameEnd)
  if (code.charCodeAt(open) !== Char.openParen) return undefined
  const literal = nextString(code, open + 1)
  if (!literal?.value.startsWith(".") || !literal.value.endsWith(".ts")) return undefined
  const comma = trivia(code, literal.end)
  return code.charCodeAt(comma) === Char.comma && importMetaUrl(code, comma + 1)
    ? literal
    : undefined
}

function importSpecifier(code: string, index: number, end: number): StringLiteral | undefined {
  if (isPrecededByDot(code, index)) return undefined
  const after = trivia(code, end)
  if (code.charCodeAt(after) === Char.openParen) return nextString(code, after + 1)
  return nextString(code, after) ?? fromSpecifier(code, after)
}

function exportSpecifier(code: string, end: number): StringLiteral | undefined {
  const after = trivia(code, end)
  const afterChar = code.charCodeAt(after)
  if (afterChar !== Char.openBrace && afterChar !== Char.asterisk) return undefined
  return fromSpecifier(code, after + 1)
}

function scanIdentifierToken(
  code: string,
  index: number,
  end: number,
  edits: StringLiteral[],
  urls: StringLiteral[],
): boolean {
  const length = end - index
  if (length === 6 && code.startsWith("import", index)) {
    const literal = importSpecifier(code, index, end)
    if (literal?.value.startsWith(".")) edits.push(literal)
    return false
  }
  if (length === 6 && code.startsWith("export", index)) {
    const literal = exportSpecifier(code, end)
    if (literal?.value.startsWith(".")) edits.push(literal)
    return false
  }
  if (length === 3 && code.startsWith("new", index)) {
    const url = moduleUrlSpecifier(code, end)
    if (url) urls.push(url)
    return true
  }
  if (length < MIN_REGEX_KEYWORD_LENGTH || length > MAX_REGEX_KEYWORD_LENGTH) return false
  return REGEX_PREV_KEYWORDS.has(code.slice(index, end))
}

function collectImportEdits(code: string): { edits: StringLiteral[]; urls: StringLiteral[] } {
  const edits: StringLiteral[] = []
  const urls: StringLiteral[] = []
  let index = 0
  let canStartRegex = true
  while (index < code.length) {
    const ch = code.charCodeAt(index)
    if (isWhitespace(code, index)) {
      index++
      continue
    }
    const commentEnd = ch === Char.slash ? skipComment(code, index) : index
    if (commentEnd !== index) {
      index = commentEnd
      continue
    }
    if (isQuote(ch)) {
      index = decodeString(code, index, ch).end
      canStartRegex = false
      continue
    }
    if (ch === Char.backtick) {
      index = skipTemplate(code, index)
      canStartRegex = false
      continue
    }
    const regexEnd = ch === Char.slash && canStartRegex ? skipRegex(code, index) : index
    if (regexEnd !== index) {
      index = regexEnd
      canStartRegex = false
      continue
    }
    const end = identifierEnd(code, index)
    if (end > index) {
      canStartRegex = scanIdentifierToken(code, index, end, edits, urls)
      index = end
      continue
    }
    canStartRegex = hasAsciiClass(ch, CharClass.regexPrev)
    index++
  }
  return { edits, urls }
}

function lookupExists(path: string, cache: Map<string, boolean> | undefined): boolean {
  if (!cache) return existsSync(path)
  const cached = cache.get(path)
  if (cached !== undefined) return cached
  const present = existsSync(path)
  cache.set(path, present)
  return present
}

function resolveLiteralEdit(
  literal: StringLiteral,
  sourceDir: string,
  source: string,
  root: string,
  existsCache: Map<string, boolean> | undefined,
): { start: number; end: number; text: string } {
  const specifier = literal.value
  const base = resolve(sourceDir, specifier)
  if (!inside(root, base)) throw new Error(`Import outside package: ${specifier} in ${source}`)
  const candidates = /\.(?:ts|js)$/.test(base)
    ? [base.replace(/\.js$/, ".ts"), base]
    : [base + ".ts", base + ".js", join(base, "index.ts"), join(base, "index.js")]
  const target = candidates.find((candidate) => lookupExists(candidate, existsCache))
  if (!target) throw new Error(`Cannot resolve ${specifier} in ${source}`)
  let output = relative(sourceDir, target).replace(/\.ts$/, ".js").replaceAll("\\", "/")
  if (!output.startsWith(".")) output = "./" + output
  return { start: literal.start, end: literal.end, text: JSON.stringify(output) }
}

/** Emit Node module paths for imports and static module URLs, leaving payload strings alone. */
export function rewriteNodeImports(
  code: string,
  source: string,
  root: string,
  options?: RewriteNodeImportsOptions,
): string {
  const { edits, urls } = collectImportEdits(code)
  const scanImports = options?.scanImports
  const scanned = scanImports ? scanImports(code) : SHARED_IMPORT_SCANNER.scanImports(code)
  const expected = scanned.map((entry) => entry.path).filter((path) => path.startsWith("."))
  if (
    expected.length !== edits.length ||
    expected.some((path, entryIndex) => path !== edits[entryIndex]?.value)
  ) {
    throw new Error(`Bun import scanner disagrees with Waffle's syntax scanner in ${source}`)
  }
  if (edits.length === 0 && urls.length === 0) return code
  const sourceDir = dirname(source)
  const resolved = edits
    .concat(urls)
    .map((literal) => resolveLiteralEdit(literal, sourceDir, source, root, options?.existsCache))
  resolved.sort((a, b) => b.start - a.start)
  for (const edit of resolved) code = code.slice(0, edit.start) + edit.text + code.slice(edit.end)
  return code
}

/**
 * This entry owns a fresh realm. Avoid resolving its module graph again in each Worker. Its map
 * leads a stack trace back to the published source, so it does not repeat that source.
 */
async function buildPreview1Worker(root: string, outdir: string): Promise<void> {
  const result = await Bun.build({
    entrypoints: [join(root, PREVIEW1_WORKER_REL)],
    target: "node",
    minify: true,
    sourcemap: "external",
  })
  const entry = result.outputs.find(({ kind }) => kind === "entry-point")
  const map = result.outputs.find(({ kind }) => kind === "sourcemap")
  if (!result.success || !entry || !map || result.outputs.length !== 2)
    throw new AggregateError(result.logs, "Expected one self-contained Preview 1 Worker")
  const output = join(outdir, PREVIEW1_WORKER_REL.replace(/\.ts$/, ".js"))
  mkdirSync(dirname(output), { recursive: true })
  await Bun.write(output, entry)
  await Bun.write(`${output}.map`, portableMap(await map.json(), root, output))
}

/** Names sources relative to the map, so the same source gives the same map in any directory. */
function portableMap(map: { sources: string[]; mappings: string }, root: string, output: string) {
  const sources = map.sources.map((source) => {
    const path = resolve(root, source)
    if (!inside(root, path))
      throw new Error(`Preview 1 Worker maps a file outside the package: ${source}`)
    return relative(dirname(output), path).replaceAll("\\", "/")
  })
  return JSON.stringify({ version: 3, sources, names: [], mappings: map.mappings })
}

function isEmittableSource(path: string): boolean {
  return /\.(?:ts|js)$/.test(path) && !path.endsWith(".d.ts")
}

interface CollectedModules {
  readonly files: string[]
  readonly prefetched: Map<string, string>
  hasPreview1: boolean
  hasProgramTools: boolean
  hasFramework: boolean
}

function collectDirectoryModules(
  root: string,
  directory: string,
  seen: Set<string>,
  collected: CollectedModules,
): void {
  const full = join(root, directory)
  if (!existsSync(full)) return
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      collectDirectoryModules(root, path, seen, collected)
      continue
    }
    if (!isEmittableSource(path)) continue
    if (path === PREVIEW1_WORKER_REL) {
      collected.hasPreview1 = true
      continue
    }
    if (seen.has(path)) continue
    seen.add(path)
    collected.files.push(path)
  }
}

async function collectFrameworkClosure(
  root: string,
  transpiler: Bun.Transpiler,
  seen: Set<string>,
  collected: CollectedModules,
): Promise<void> {
  const pending = [FRAMEWORK_ENTRY_REL, FRAMEWORK_PAGE_REL]
  const visited = new Set<string>()
  while (pending.length) {
    const path = pending.pop()
    if (path === undefined || visited.has(path)) continue
    visited.add(path)
    const source = join(root, path)
    const text = await Bun.file(source).text()
    if (isEmittableSource(path) && path !== PREVIEW1_WORKER_REL && !seen.has(path)) {
      seen.add(path)
      collected.files.push(path)
      collected.prefetched.set(path, text)
    }
    const imports = transpiler.scanImports(text).filter((entry) => entry.path.startsWith("."))
    for (const entry of imports) {
      const target = relative(root, resolve(dirname(source), entry.path.replace(/\.js$/, ".ts")))
      pending.push(target)
    }
  }
}

async function collectNodeModules(
  root: string,
  transpiler: Bun.Transpiler,
): Promise<CollectedModules> {
  const seen = new Set<string>()
  const collected: CollectedModules = {
    files: [],
    prefetched: new Map(),
    hasPreview1: false,
    hasProgramTools: existsSync(join(root, "tooling/program")),
    hasFramework: existsSync(join(root, FRAMEWORK_ENTRY_REL)),
  }
  for (const directory of EMIT_DIRECTORIES)
    collectDirectoryModules(root, directory, seen, collected)
  for (const file of EXPLICIT_FILES) {
    if (!existsSync(join(root, file)) || seen.has(file)) continue
    seen.add(file)
    collected.files.push(file)
  }
  if (collected.hasProgramTools) collectDirectoryModules(root, "tooling/program", seen, collected)
  if (collected.hasFramework) await collectFrameworkClosure(root, transpiler, seen, collected)
  return collected
}

function ensureOutputDirectories(outdir: string, files: readonly string[]): void {
  const created = new Set<string>()
  for (const path of files) {
    const dir = dirname(join(outdir, path.replace(/\.ts$/, ".js")))
    if (created.has(dir)) continue
    mkdirSync(dir, { recursive: true })
    created.add(dir)
  }
}

function firstRejection(results: readonly PromiseSettledResult<unknown>[]): unknown {
  for (const result of results) {
    if (result.status === "rejected") return result.reason
  }
  return undefined
}

async function emitModuleBatch(
  root: string,
  outdir: string,
  files: readonly string[],
  prefetched: ReadonlyMap<string, string>,
  transpiler: Bun.Transpiler,
  rewriteOptions: RewriteNodeImportsOptions,
): Promise<void> {
  const results = await Promise.allSettled(
    files.map(async (path) => {
      const source = join(root, path)
      const output = join(outdir, path.replace(/\.ts$/, ".js"))
      let code = prefetched.get(path) ?? (await Bun.file(source).text())
      if (path.endsWith(".ts")) code = transpiler.transformSync(code)
      code = rewriteNodeImports(code, source, root, rewriteOptions)
      await Bun.write(output, code)
    }),
  )
  const failure = firstRejection(results)
  if (failure !== undefined) throw failure
}

async function emitAllModules(
  root: string,
  outdir: string,
  collected: CollectedModules,
  transpiler: Bun.Transpiler,
): Promise<void> {
  const rewriteOptions: RewriteNodeImportsOptions = { existsCache: new Map<string, boolean>() }
  for (let start = 0; start < collected.files.length; start += EMIT_BATCH_SIZE) {
    await emitModuleBatch(
      root,
      outdir,
      collected.files.slice(start, start + EMIT_BATCH_SIZE),
      collected.prefetched,
      transpiler,
      rewriteOptions,
    )
  }
}

export async function buildNodeModules(
  root = import.meta.dir,
  prepareNetwork = buildNetwork,
  prepareProgramTools: (root: string) => void | Promise<void> = packageProgramTools,
): Promise<void> {
  await prepareNetwork(root)
  await prepareProgramTools(root)
  const outdir = join(root, "dist")
  rmSync(outdir, { recursive: true, force: true })
  const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser" })
  const collected = await collectNodeModules(root, transpiler)
  ensureOutputDirectories(outdir, collected.files)
  const tasks: Promise<void>[] = []
  if (collected.hasPreview1) tasks.push(buildPreview1Worker(root, outdir))
  if (collected.hasFramework) tasks.push(buildFrameworkBootstrap(root, outdir))
  tasks.push(emitAllModules(root, outdir, collected, transpiler))
  const failure = firstRejection(await Promise.allSettled(tasks))
  if (failure !== undefined) throw failure
  if (collected.hasProgramTools) {
    mkdirSync(join(outdir, "tooling/program"), { recursive: true })
    // Derivations bind original TypeScript bytes, not transpiler output.
    for (const file of programToolSources)
      copyFileSync(join(root, "tooling/program", file), join(outdir, "tooling/program", file))
    copyFileSync(
      join(root, "tooling/program/program-transformer.json"),
      join(outdir, "tooling/program/program-transformer.json"),
    )
  }
  mkdirSync(join(outdir, "browser/net"), { recursive: true })
  for (const asset of NETWORK_ASSETS)
    copyFileSync(join(root, "browser/net", asset), join(outdir, "browser/net", asset))
}

export async function buildFrameworkBootstrap(
  root = import.meta.dir,
  outdir = join(root, "dist"),
): Promise<void> {
  const bootstrap = await Bun.build({
    entrypoints: [join(root, "testing/page-runner/framework-bootstrap-main.ts")],
    target: "browser",
    format: "iife",
    minify: true,
  })
  if (!bootstrap.success || !bootstrap.outputs[0])
    throw new AggregateError(bootstrap.logs, "Framework bootstrap build failed")
  mkdirSync(join(outdir, "testing/page-runner"), { recursive: true })
  await Bun.write(join(outdir, "testing/page-runner/framework-bootstrap.js"), bootstrap.outputs[0])
}

if (import.meta.main) await buildNodeModules()
