import { createHash } from "node:crypto"
import { copyFile, mkdir, readFile, readdir, writeFile, mkdtemp, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { NETWORK_TRANSLATOR, provisionNetworkTranslator } from "./network-translator.js"
import { networkGrowth, verifyNetworkGrowth } from "./network-growth.js"

export const NETWORK_ASSETS = [
  "network.wasm",
  "network.sha256",
  "network.buffer.js",
  "network.buffer.sha256",
  "network.input-hash",
  "network.growth.json",
]
const WASM_PAGE_BYTES = 65_536
const NETWORK_ENVELOPE_PAGES = 16_384
const NETWORK_ENVELOPE_BYTES = NETWORK_ENVELOPE_PAGES * WASM_PAGE_BYTES
const RESIZABLE_PROMOTION_THRESHOLD_BYTES = 4 * 1024 * 1024
const EXPLICIT_VIEW_ARGUMENTS = 3
const EXPECTED_HEAP_DECLARATIONS = 8
const EXPECTED_BUFFER_VIEWS = 9
const BUFFER_VIEW_TARGETS = new Set(["buffer", "nextBuffer"])

const INSTANTIATE_SIGNATURE = "function instantiate(info) {"
const PATCHED_INSTANTIATE_SIGNATURE = "function instantiate(info, options) {"
const ASM_FUNC_SIGNATURE = "function asmFunc(imports) {"
const PATCHED_ASM_FUNC_SIGNATURE = "function asmFunc(imports, options) {"
const ASM_FUNC_RETURN = "  return asmFunc(info);\n}"
const PATCHED_ASM_FUNC_RETURN = "  return asmFunc(info, options);\n}"
const BUFFER_VIEW_DECLARATION = "  var bufferView;\n"
const BUFFER_VIEW_COPY = "bufferView.copyWithin("
const BUFFER_VIEW_FILL = "bufferView.fill("
const BUFFER_VIEW_BINDING = "\n bufferView = HEAPU8;\n"
const MEMORY_EXPORT_BLOCK = [
  '  "memory": Object.create(Object.prototype, {',
  '   "grow": {',
  '    "value": __wasm_memory_grow',
  "   }, ",
  '   "buffer": {',
  '    "get": function () {',
  "     return buffer;",
  "    }",
  "    ",
  "   }",
  "  }),",
].join("\n")
const INITIAL_MEMORY_BLOCK_PATTERN =
  / var buffer = new ArrayBuffer\((\d+)\);\n var HEAP8 = new Int8Array\(buffer\);\n var HEAP16 = new Int16Array\(buffer\);\n var HEAP32 = new Int32Array\(buffer\);\n var HEAPU8 = new Uint8Array\(buffer\);\n var HEAPU16 = new Uint16Array\(buffer\);\n var HEAPU32 = new Uint32Array\(buffer\);\n var HEAPF32 = new Float32Array\(buffer\);\n var HEAPF64 = new Float64Array\(buffer\);/g
const MEMORY_SIZE_DECLARATION_PATTERN = /\bfunction\s+__wasm_memory_size\s*\(/g
const MEMORY_GROW_DECLARATION_PATTERN = /\bfunction\s+__wasm_memory_grow\s*\(/g
const HEAP_FUNCTION_PATTERN = /\bfunction\s+HEAP\w*\b/g
const VAR_DECLARATION_PATTERN = /\b(?:var|let|const)\s+/g
const IDENTIFIER_START_PATTERN = /[A-Za-z_$]/
const IDENTIFIER_PART_PATTERN = /[A-Za-z0-9_$]/
const OPEN_DELIMITERS = new Set(["(", "[", "{"])
const CLOSE_DELIMITERS = new Set([")", "]", "}"])
const QUOTE_DELIMITERS = new Set(['"', "'", "`"])
const TYPED_VIEW_PATTERN =
  /\bnew\s+(?:(?:Int|Uint|BigInt|BigUint)(?:8|16|32|64)|Float(?:32|64)|Uint8Clamped)Array\s*\(([^)]*)\)|\bnew\s+DataView\s*\(([^)]*)\)/g
const MEMORY_GROW_BLOCK = [
  " function __wasm_memory_size() {",
  "  return buffer.byteLength >> 16;",
  " }",
  " ",
  " function __wasm_memory_grow(pagesToAdd) {",
  "  pagesToAdd = pagesToAdd | 0;",
  "  var oldPages = __wasm_memory_size() | 0;",
  "  var newPages = oldPages + pagesToAdd | 0;",
  "  if ((oldPages < newPages) && (newPages < 65536)) {",
  "   var newBuffer = new ArrayBuffer(newPages << 16);",
  "   var newHEAP8 = new Int8Array(newBuffer);",
  "   newHEAP8.set(HEAP8);",
  "   HEAP8 = new Int8Array(newBuffer);",
  "   HEAP16 = new Int16Array(newBuffer);",
  "   HEAP32 = new Int32Array(newBuffer);",
  "   HEAPU8 = new Uint8Array(newBuffer);",
  "   HEAPU16 = new Uint16Array(newBuffer);",
  "   HEAPU32 = new Uint32Array(newBuffer);",
  "   HEAPF32 = new Float32Array(newBuffer);",
  "   HEAPF64 = new Float64Array(newBuffer);",
  "   buffer = newBuffer;",
  "   bufferView = HEAPU8;",
  "  }",
  "  return oldPages;",
  " }",
].join("\n")

const checksum = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")

function countOccurrences(source: string, needle: string): number {
  let count = 0
  let offset = 0
  for (;;) {
    const found = source.indexOf(needle, offset)
    if (found < 0) return count
    count++
    offset = found + needle.length
  }
}

function assertSingleOccurrence(source: string, needle: string, label: string): void {
  const count = countOccurrences(source, needle)
  if (count !== 1)
    throw new Error(
      `Expected exactly 1 occurrence of ${label} in translated network, found ${count}`,
    )
}

function assertSingleMatch(source: string, pattern: RegExp, label: string): void {
  const count = Array.from(source.matchAll(pattern)).length
  if (count !== 1)
    throw new Error(
      `Expected exactly 1 occurrence of ${label} in translated network, found ${count}`,
    )
}

function skipStringLiteral(source: string, index: number, quote: string): number {
  let cursor = index + 1
  while (cursor < source.length) {
    const ch = source[cursor]!
    if (ch === "\\") {
      cursor += 2
      continue
    }
    if (ch === quote) return cursor + 1
    cursor++
  }
  return cursor
}

function readIdentifierEnd(source: string, start: number): number {
  let end = start + 1
  while (end < source.length && IDENTIFIER_PART_PATTERN.test(source[end]!)) end++
  return end
}

function countDeclaratorHeapNames(source: string, start: number): number {
  let count = 0
  let depth = 0
  let inInitializer = false
  let cursor = start
  while (cursor < source.length) {
    const ch = source[cursor]!
    if (QUOTE_DELIMITERS.has(ch)) {
      cursor = skipStringLiteral(source, cursor, ch)
      continue
    }
    if (OPEN_DELIMITERS.has(ch)) {
      depth++
      cursor++
      continue
    }
    if (CLOSE_DELIMITERS.has(ch)) {
      if (--depth < 0) return count
      cursor++
      continue
    }
    if (depth === 0 && ch === ";") return count
    if (depth === 0 && (ch === "," || (!inInitializer && ch === "="))) {
      inInitializer = ch === "="
      cursor++
      continue
    }
    if (!inInitializer && IDENTIFIER_START_PATTERN.test(ch)) {
      const end = readIdentifierEnd(source, cursor)
      if (source.slice(cursor, end).startsWith("HEAP")) count++
      cursor = end
      continue
    }
    cursor++
  }
  return count
}

function countHeapDeclarations(source: string): number {
  let count = Array.from(source.matchAll(HEAP_FUNCTION_PATTERN)).length
  for (const match of source.matchAll(VAR_DECLARATION_PATTERN)) {
    const start = (match.index ?? 0) + match[0].length
    count += countDeclaratorHeapNames(source, start)
  }
  return count
}

function replaceOnce(source: string, needle: string, replacement: string, label: string): string {
  assertSingleOccurrence(source, needle, label)
  return source.replace(needle, () => replacement)
}

function initialMemoryReplacement(initialBytes: number): string {
  return [
    ' var canResize = (options === undefined || options.resizable !== false) && typeof ArrayBuffer.prototype.resize === "function";',
    ` var buffer = new ArrayBuffer(${initialBytes});`,
    " var HEAP8, HEAP16, HEAP32, HEAPU8, HEAPU16, HEAPU32, HEAPF32, HEAPF64;",
    " function __bindViews(nextBuffer, byteLength) {",
    "  HEAP8 = new Int8Array(nextBuffer, 0, byteLength);",
    "  HEAP16 = new Int16Array(nextBuffer, 0, byteLength >>> 1);",
    "  HEAP32 = new Int32Array(nextBuffer, 0, byteLength >>> 2);",
    "  HEAPU8 = new Uint8Array(nextBuffer, 0, byteLength);",
    "  HEAPU16 = new Uint16Array(nextBuffer, 0, byteLength >>> 1);",
    "  HEAPU32 = new Uint32Array(nextBuffer, 0, byteLength >>> 2);",
    "  HEAPF32 = new Float32Array(nextBuffer, 0, byteLength >>> 2);",
    "  HEAPF64 = new Float64Array(nextBuffer, 0, byteLength >>> 3);",
    "  buffer = nextBuffer;",
    "  bufferView = HEAPU8;",
    " }",
    ` __bindViews(buffer, ${initialBytes});`,
  ].join("\n")
}

function memoryGrowReplacement(): string {
  return [
    " function __wasm_memory_size() {",
    "  return buffer.byteLength >>> 16;",
    " }",
    " ",
    " function __wasm_memory_grow(pagesToAdd) {",
    "  pagesToAdd = pagesToAdd >>> 0;",
    "  var oldPages = buffer.byteLength >>> 16;",
    "  if (pagesToAdd === 0) return oldPages;",
    "  var newPages = oldPages + pagesToAdd;",
    `  if (newPages > ${NETWORK_ENVELOPE_PAGES}) return -1;`,
    `  var newBytes = newPages * ${WASM_PAGE_BYTES};`,
    "  if (buffer.resizable && newBytes <= buffer.maxByteLength) {",
    "   buffer.resize(newBytes);",
    "   __bindViews(buffer, newBytes);",
    "   return oldPages;",
    "  }",
    "  var nextBuffer;",
    `  if (canResize && newBytes >= ${RESIZABLE_PROMOTION_THRESHOLD_BYTES}) {`,
    "   try {",
    `    nextBuffer = new ArrayBuffer(newBytes, { maxByteLength: ${NETWORK_ENVELOPE_BYTES} });`,
    "   } catch {",
    "    canResize = false;",
    "    nextBuffer = new ArrayBuffer(newBytes);",
    "   }",
    "  } else {",
    "   nextBuffer = new ArrayBuffer(newBytes);",
    "  }",
    "  new Uint8Array(nextBuffer, 0, buffer.byteLength).set(HEAPU8);",
    "  __bindViews(nextBuffer, newBytes);",
    "  return oldPages;",
    " }",
  ].join("\n")
}

function assertExplicitBufferViews(source: string): void {
  let bufferViews = 0
  for (const match of source.matchAll(TYPED_VIEW_PATTERN)) {
    const rawArgs = match[1] ?? match[2] ?? ""
    const args = rawArgs
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
    const target = args[0]
    if (target === undefined || !BUFFER_VIEW_TARGETS.has(target)) continue
    if (args.length !== EXPLICIT_VIEW_ARGUMENTS)
      throw new Error(`Expected explicit 3-argument view constructor, found: ${match[0]}`)
    bufferViews++
  }
  if (bufferViews !== EXPECTED_BUFFER_VIEWS)
    throw new Error(
      `Expected ${EXPECTED_BUFFER_VIEWS} explicit-length buffer views, found ${bufferViews}`,
    )
}

/** Fail-closed transform of Binaryen 132 wasm2js output for lazy resizable linear memory. */
export function patchNetworkBuffer(source: string): string {
  if (!source.startsWith(INSTANTIATE_SIGNATURE))
    throw new Error("Unexpected network translator factory signature")
  if (!source.trimEnd().endsWith(ASM_FUNC_RETURN))
    throw new Error("Unexpected network translator factory tail")
  assertSingleOccurrence(source, BUFFER_VIEW_DECLARATION, "bufferView declaration")
  assertSingleOccurrence(source, BUFFER_VIEW_COPY, "bulk-memory bufferView copy")
  assertSingleOccurrence(source, BUFFER_VIEW_FILL, "bulk-memory bufferView fill")
  assertSingleOccurrence(source, BUFFER_VIEW_BINDING, "initial bufferView binding")
  assertSingleOccurrence(source, MEMORY_EXPORT_BLOCK, "live memory buffer getter")
  assertSingleMatch(source, MEMORY_SIZE_DECLARATION_PATTERN, "__wasm_memory_size declaration")
  assertSingleMatch(source, MEMORY_GROW_DECLARATION_PATTERN, "__wasm_memory_grow declaration")
  const memoryMatches = Array.from(source.matchAll(INITIAL_MEMORY_BLOCK_PATTERN))
  if (memoryMatches.length !== 1)
    throw new Error(
      `Expected exactly 1 initial memory/HEAP block in translated network, found ${memoryMatches.length}`,
    )
  const initialMatch = memoryMatches[0]!
  const initialBytes = Number(initialMatch[1])
  if (
    !Number.isSafeInteger(initialBytes) ||
    initialBytes <= 0 ||
    initialBytes % WASM_PAGE_BYTES !== 0 ||
    initialBytes > NETWORK_ENVELOPE_BYTES
  )
    throw new Error(`Invalid translated network initial byte length: ${initialMatch[1]}`)
  const heapDeclarationCount = countHeapDeclarations(source)
  if (heapDeclarationCount !== EXPECTED_HEAP_DECLARATIONS)
    throw new Error(
      `Unexpected HEAP* declarations in translated network: expected ${EXPECTED_HEAP_DECLARATIONS}, found ${heapDeclarationCount}`,
    )
  let patched = replaceOnce(
    source,
    INSTANTIATE_SIGNATURE,
    PATCHED_INSTANTIATE_SIGNATURE,
    "instantiate signature",
  )
  patched = replaceOnce(patched, ASM_FUNC_SIGNATURE, PATCHED_ASM_FUNC_SIGNATURE, "asmFunc header")
  patched = replaceOnce(patched, ASM_FUNC_RETURN, PATCHED_ASM_FUNC_RETURN, "asmFunc return")
  patched = replaceOnce(
    patched,
    initialMatch[0],
    initialMemoryReplacement(initialBytes),
    "initial memory/HEAP block",
  )
  patched = replaceOnce(
    patched,
    MEMORY_GROW_BLOCK,
    memoryGrowReplacement(),
    "__wasm_memory_size/__wasm_memory_grow block",
  )
  assertExplicitBufferViews(patched)
  new Bun.Transpiler({ loader: "js" }).transformSync(patched)
  return patched
}

export async function networkInputHash(root: string): Promise<string> {
  const hash = createHash("sha256")
  const inputs = [
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    "network/Cargo.toml",
    "tooling/build-network.ts",
    "tooling/network-translator.ts",
    "tooling/network-translator/package.json",
    "tooling/network-translator/bun.lock",
    "tooling/network-growth.ts",
  ]
  for (const entry of (await readdir(join(root, "network/src"))).toSorted())
    inputs.push(`network/src/${entry}`)
  for (const path of inputs) {
    hash.update(path)
    hash.update(await readFile(join(root, path)))
  }
  return hash.digest("hex")
}

/** Verify restored bytes without invoking Cargo, including in browser jobs. */
export async function verifyNetwork(root: string): Promise<void> {
  const directory = join(root, "browser/net")
  const hash = await networkInputHash(root)
  if ((await readFile(join(directory, "network.input-hash"), "utf8")) !== hash)
    throw new Error("Network artifact input hash does not match this source")
  for (const [artifact, stamp] of [
    ["network.wasm", "network.sha256"],
    ["network.buffer.js", "network.buffer.sha256"],
  ]) {
    if (!artifact || !stamp) throw new Error("Invalid network artifact pair")
    const bytes = await readFile(join(directory, artifact))
    if ((await readFile(join(directory, stamp), "utf8")) !== checksum(bytes))
      throw new Error(`Network artifact checksum does not match ${artifact}`)
  }
  const growth: unknown = JSON.parse(await readFile(join(directory, "network.growth.json"), "utf8"))
  verifyNetworkGrowth(growth)
  if (
    typeof growth !== "object" ||
    growth === null ||
    !("inputHash" in growth) ||
    growth.inputHash !== hash ||
    !("wasmSha256" in growth) ||
    growth.wasmSha256 !== (await readFile(join(directory, "network.sha256"), "utf8"))
  )
    throw new Error("Network growth proof does not match producer inputs and artifact")
}

async function compileNetwork(root: string): Promise<string> {
  if (process.env.WAFFLE_NETWORK_PREBUILT === "1")
    throw new Error(
      "Network artifact missing, stale or corrupt; Cargo and translation are forbidden in this job",
    )
  const target = process.env.CARGO_TARGET_DIR ?? join(root, "target")
  const child = Bun.spawn(
    [
      "cargo",
      "build",
      "-p",
      "waffle-tcp",
      "--release",
      "--target",
      "wasm32-unknown-unknown",
      "--locked",
    ],
    {
      cwd: root,
      env: { ...process.env, CARGO_TARGET_DIR: target },
      stdout: "inherit",
      stderr: "inherit",
    },
  )
  if ((await child.exited) !== 0)
    throw new Error(
      "Network WASM build failed. Install the pinned Rust toolchain and wasm32-unknown-unknown target.",
    )
  return join(target, "wasm32-unknown-unknown/release/waffle_tcp.wasm")
}

/** prepare reuses only an intact exact-input artifact, never stale restored bytes. */
export async function buildNetwork(root: string, compile = compileNetwork): Promise<void> {
  try {
    await verifyNetwork(root)
    return
  } catch {
    // Local source installs rebuild; CI consumers reject here through compileNetwork.
  }
  const hash = await networkInputHash(root)
  const output = await compile(root)
  if (!existsSync(output)) throw new Error(`Network compiler did not produce ${output}`)
  const bytes = await readFile(output)
  const wasmSha256 = checksum(bytes)
  const growth = await networkGrowth(new Uint8Array(bytes))
  console.log(
    `Network allocator: ${growth.growthPages.length} slabs, max ${Math.max(...growth.growthPages)} pages, peak ${growth.peakPages} pages`,
  )
  const directory = join(root, "browser/net")
  const translated = await translateNetwork(output)
  await mkdir(directory, { recursive: true })
  await copyFile(output, join(directory, "network.wasm"))
  const generated = `// Generated by Binaryen 132.0.0 from network.wasm SHA-256 ${wasmSha256}.\n// Contains runtime support from Binaryen, Apache-2.0; see LICENSES/Apache-2.0.txt.\n// Copyright 2015 WebAssembly Community Group participants.\nexport ${translated}`
  await writeFile(join(directory, "network.buffer.js"), generated)
  await writeFile(join(directory, "network.sha256"), wasmSha256)
  await writeFile(join(directory, "network.buffer.sha256"), checksum(generated))
  await writeFile(
    join(directory, "network.growth.json"),
    JSON.stringify({ inputHash: hash, wasmSha256, ...growth }),
  )
  // Publish the shared input stamp last: a partial build is never accepted.
  await writeFile(join(directory, "network.input-hash"), hash)
}
async function translateNetwork(wasm: string): Promise<string> {
  const executable = await provisionNetworkTranslator()
  const temporary = await mkdtemp(
    join(process.env.TMPDIR ?? (await import("node:os")).tmpdir(), "waffle-network-translate-"),
  )
  try {
    const raw = join(temporary, "network.js")
    const child = Bun.spawn(
      [process.execPath, executable].concat(NETWORK_TRANSLATOR.flags, [wasm, "-o", raw]),
      { stdout: "inherit", stderr: "inherit" },
    )
    if ((await child.exited) !== 0) throw new Error("Pinned network translation failed")
    const source = await readFile(raw, "utf8")
    return patchNetworkBuffer(source)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
if (import.meta.main) {
  const root = join(import.meta.dir, "..")
  if (process.argv.includes("--verify")) await verifyNetwork(root)
  else await buildNetwork(root)
}
