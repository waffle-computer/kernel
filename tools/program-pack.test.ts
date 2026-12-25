// The packing step: a staged program that forks comes with files of copies, which a page asks for.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { after, before, test } from "node:test"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { readPreparedReceipt } from "../packages/waffle/core/wasi/prepared-receipt.ts"
import { ContinuationAbi } from "../packages/waffle/interrupt/continuation-abi.ts"
import {
  loadProgramPacking,
  loadWafflifyPreparation,
  type PackedProgramOperation,
  stagedProgramFiles,
  stageProgram,
  validatePreparedProgram,
} from "./program-build-tools.ts"
import { programBytesIdentity } from "./program-derivation.ts"
import { linkForkingProgram } from "./program-fork-fixture.ts"
import type { ProgramPackOptions } from "./program-pack.ts"
import { cappedWasiFixture } from "./wasi-artifact-fixture.ts"

/** It forks in two functions, `often` and `seldom`. */
const guest = resolve(
  import.meta.dirname,
  "../packages/waffle/tests/kernel/guests/forks/two-ways.c",
)
const apart = { insideBytes: 0 }
const wafflify = await loadWafflifyPreparation()
const packing = await loadProgramPacking()

let directory: string
let forking: string
before(() => {
  const parent = resolve(import.meta.dirname, "../.build")
  mkdirSync(parent, { recursive: true })
  directory = mkdtempSync(resolve(parent, "program-pack-"))
  forking = resolve(directory, "forking.wasm")
  linkForkingProgram(forking, readFileSync(guest, "utf8"))
})
after(() => rmSync(directory, { recursive: true, force: true }))

function staged(
  source: string,
  options: Omit<ProgramPackOptions, "id">,
  verification: Parameters<typeof stageProgram>[2] = { forkProfile: ContinuationAbi.fork_profile },
) {
  const out = resolve(directory, "dist")
  mkdirSync(out, { recursive: true })
  const path = resolve(out, "program.wasm")
  const prepare = packing(wafflify, { id: "program", ...options })
  const receipt = stageProgram(source, path, verification, undefined, { prepare })
  const bytes = readFileSync(path)
  validatePreparedProgram(receipt, bytes)
  const { packed } = receipt.operations.at(-1) as PackedProgramOperation
  assert.deepEqual(receipt.output, programBytesIdentity(bytes))
  for (const { suffix, ...identity } of packed.copies) {
    const copies = readFileSync(resolve(out, `program${suffix}`))
    assert.deepEqual(programBytesIdentity(copies), identity)
    assert.ok(WebAssembly.validate(copies))
  }
  const files = stagedProgramFiles("program", { prepare }, packed.copies.length)
  assert.deepEqual(readdirSync(out).toSorted(), files.toSorted())
  return { ...packed, output: receipt.output }
}

test("the list of a recipe decides what is in the first file", () => {
  const all = staged(forking, apart)
  assert.deepEqual(
    all.copies.map(({ suffix }) => suffix),
    [".fork.wasm"],
  )
  const { copies, program, unknownForks } = staged(forking, {
    ...apart,
    usualForks: ["often", "nobody_has_this"],
  })
  assert.deepEqual(
    copies.map(({ suffix }) => suffix),
    [".fork.wasm", ".fork-rest.wasm"],
  )
  assert.deepEqual(unknownForks, ["nobody_has_this"])
  assert.deepEqual(program, all.program)
  assert.ok(copies[0]!.bytes < all.copies[0]!.bytes)
})

test("another list gives another program, so a page never takes files of both", () => {
  const [often, again, seldom] = [["often"], ["often"], ["seldom"]].map((usualForks) =>
    staged(forking, { ...apart, usualForks }),
  )
  assert.deepEqual(again, often)
  assert.deepEqual(seldom!.program, often!.program)
  assert.notEqual(seldom!.output.sha256, often!.output.sha256)
})

/** What a package's index imports. Each call reads the file again. */
async function generated() {
  const { href } = pathToFileURL(resolve(directory, "dist/program-prepared.ts"))
  const { prepared } = (await import(`${href}?${++imports}`)) as { prepared: unknown }
  return readPreparedReceipt(prepared)
}
let imports = 0

test("the generated module says where the files of copies are", async () => {
  const { output } = staged(forking, { ...apart, usualForks: ["often"] })
  const prepared = await generated()
  assert.deepEqual({ ...prepared.output }, output)
  assert.deepEqual(
    prepared.copies,
    [".fork.wasm", ".fork-rest.wasm"].map(
      (suffix) => pathToFileURL(resolve(directory, `dist/program${suffix}`)).href,
    ),
  )
  staged(forking, {})
  assert.equal((await generated()).copies, undefined)
})

test("staging removes the files that an earlier program had more", () => {
  assert.equal(staged(forking, { ...apart, usualForks: ["often"] }).copies.length, 2)
  assert.equal(staged(forking, apart).copies.length, 1)
  // Copies as small as these are inside the program, unless the recipe says otherwise.
  assert.equal(staged(forking, {}).copies.length, 0)
})

test("a program that never forks is packed without copies", () => {
  const source = resolve(directory, "plain.wasm")
  writeFileSync(source, cappedWasiFixture)
  const { copies, unknownForks } = staged(source, { ...apart, usualForks: ["often"] }, {})
  assert.deepEqual(copies, [])
  assert.deepEqual(unknownForks, ["often"])
})
