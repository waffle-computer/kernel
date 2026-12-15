import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { programBytesIdentity, validateProgramDerivation } from "./program-derivation.ts"
import { stageProgram, stripWasmNames } from "./program-build-tools.ts"
import { wafflifyExecutable, wafflifyPreparation } from "./program-wafflify.ts"
import { writeFixtureSdk } from "./wasi-sjlj-flags-fixture.ts"

// Build the native CLI before any test runs; see `wafflifyExecutable`.
wafflifyExecutable()

const header = [0, 97, 115, 109, 1, 0, 0, 0]
const named = Uint8Array.from(header.concat([5, 5, 1, 1, 1, 128, 32], [0, 5, 4, 110, 97, 109, 101]))

function encodeU32(value: number): number[] {
  const bytes: number[] = []
  do {
    const part = value & 127
    value >>>= 7
    bytes.push(part | (value ? 128 : 0))
  } while (value)
  return bytes
}

function encodeText(value: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(value))
  return encodeU32(bytes.length).concat(bytes)
}

function encodeSection(kind: number, body: number[]): number[] {
  return [kind].concat(encodeU32(body.length), body)
}

function encodeStoreBody(address: number, value: number): number[] {
  // locals=0, i32.const address, i32.const value, i32.store align=2 offset=0, end
  const body = [0, 0x41].concat(encodeU32(address), [0x41], encodeU32(value), [0x36, 2, 0, 0x0b])
  return encodeU32(body.length).concat(body)
}

function profileGuest(): Uint8Array {
  const names = ["_start", "record_route"]
  const imports = [1].concat(encodeText("runtime_fs"), encodeText("cwd_route"), [0, 1])
  const bodies = [[6, 0, 0x10, 0, 0x1a, 0x01, 0x0b], encodeStoreBody(0, 1)]
  const nameEntries = names.flatMap((name, index) => encodeU32(index + 1).concat(encodeText(name)))
  return Uint8Array.from(
    header.concat(
      encodeSection(1, [2, 0x60, 0, 0, 0x60, 0, 1, 0x7f]),
      encodeSection(2, imports),
      encodeSection(3, encodeU32(names.length).concat(names.map(() => 0))),
      encodeSection(5, [1, 1, 1].concat(encodeU32(4096))),
      encodeSection(7, [2].concat(encodeText("_start"), [0, 1], encodeText("memory"), [2, 0])),
      encodeSection(10, encodeU32(bodies.length).concat(...bodies)),
      encodeSection(
        0,
        encodeText("name").concat(encodeSection(1, encodeU32(names.length).concat(nameEntries))),
      ),
    ),
  )
}

function custom(name: string, content: readonly number[] = []) {
  const text = Array.from(new TextEncoder().encode(name))
  const payload = [text.length].concat(text, content)
  assert.ok(payload.length < 128)
  return [0, payload.length].concat(payload)
}

function scratchRoot(context: TestContext, prefix: string): string {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(resolve(parent, prefix))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test("stageProgram strips name sections, preserves source proof, and emits optional symbols", (context) => {
  const root = scratchRoot(context, "name-strip-stage-")
  const sdk = scratchRoot(context, "name-strip-sdk-")
  writeFixtureSdk(sdk)
  const guest = profileGuest()
  const source = resolve(root, "guest.wasm")
  writeFileSync(source, guest)
  for (const emitSymbols of [false, true]) {
    const output = resolve(root, emitSymbols ? "with-symbols.wasm" : "without-symbols.wasm")
    stageProgram(source, output, { sdk }, undefined, { emitSymbols, prepare: wafflifyPreparation })
    assert.deepEqual(readFileSync(source), Buffer.from(guest), "source proof remains untouched")
    const stagedBytes = readFileSync(output)
    assert.equal(
      WebAssembly.Module.customSections(new WebAssembly.Module(stagedBytes), "name").length,
      0,
    )
    const metadata = JSON.parse(readFileSync(output.replace(/\.wasm$/, "-program.json"), "utf8"))
    const sidecar = output.replace(/\.wasm$/, "-symbols.json")
    assert.equal(metadata.symbols !== undefined, emitSymbols)
    assert.equal(existsSync(sidecar), emitSymbols)
    validateProgramDerivation(
      metadata,
      stagedBytes,
      undefined,
      emitSymbols ? readFileSync(sidecar) : undefined,
      wafflifyPreparation,
    )
    assert.deepEqual(metadata.input, programBytesIdentity(guest))
  }
})

test("only name sections are removed, including repeated sections between code and metadata", () => {
  const preserved = custom("producers", [1, 2]).concat(
    custom("target_features", [3]),
    custom("dylink.0", [4, 5]),
    custom(".debug_info", [6]),
    custom("Name", [7]),
    custom("\uFEFFname", [9]),
    custom("", [8]),
    [5, 5, 1, 1, 1, 128, 32],
  )
  const input = Uint8Array.from(header.concat(custom("name"), preserved, custom("name", [0, 0])))
  const output = stripWasmNames(input)
  assert.deepEqual(Array.from(output), header.concat(preserved))
  assert.deepEqual(
    Array.from(input),
    header.concat(custom("name"), preserved, custom("name", [0, 0])),
  )
  assert.equal(stripWasmNames(output), output, "idempotent no-name identity")
})

test("no-name input is returned without copying or re-encoding padded section lengths", () => {
  const bytes = Uint8Array.from(header.concat([0, 0x82, 0, 0, 0]))
  assert.equal(stripWasmNames(bytes), bytes)
  const buffer = Buffer.from(header)
  assert.equal(stripWasmNames(buffer), buffer)
})

test("malformed framing is rejected even after a removable name section", () => {
  const malformed = [
    header.slice(0, -1),
    [0, 97, 115, 109, 2, 0, 0, 0],
    header.concat([0]),
    header.concat([0, 0x80]),
    header.concat([0, 0xff, 0xff, 0xff, 0xff, 0x10]),
    header.concat([0, 0x80, 0x80, 0x80, 0x80, 0x80, 0]),
    header.concat([1, 3, 0]),
    header.concat([0, 0]),
    header.concat([0, 1, 0x80]),
    header.concat([0, 2, 4, 110]),
    header.concat([0, 2, 1, 0xff]),
    header.concat(custom("name"), [0, 9, 4, 110, 97, 109, 101]),
  ]
  for (const bytes of malformed) assert.throws(() => stripWasmNames(Uint8Array.from(bytes)))
})

test("failed staging does not replace an existing destination", (context) => {
  const root = scratchRoot(context, "name-strip-failure-")
  const input = resolve(root, "bad.wasm")
  const output = resolve(root, "output.wasm")
  writeFileSync(input, named.subarray(0, -1))
  writeFileSync(output, "untouched")
  writeFileSync(`${output}.gz`, "untouched gzip")
  writeFileSync(`${output}.br`, "untouched Brotli")
  assert.throws(() => stageProgram(input, output))
  assert.equal(readFileSync(output, "utf8"), "untouched")
  assert.equal(readFileSync(`${output}.gz`, "utf8"), "untouched gzip")
  assert.equal(readFileSync(`${output}.br`, "utf8"), "untouched Brotli")
})
