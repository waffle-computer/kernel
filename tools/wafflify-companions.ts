// Builds many companions with the `wafflify.wasm` a page loads, whose output only the browser
// checks, and again with the preparation build, which checks what it writes against the proposals
// Wafflify admits. The two have to accept the same programs and return the same bytes.
//
//   WAFFLIFY_COMPANION_INPUTS=DIR cargo test --manifest-path crates/Cargo.toml -p wafflify
//   bun tools/wafflify-companions.ts tests DIR   the programs those tests wrote into DIR
//   bun tools/wafflify-companions.ts programs    dash, Bash and git of the pinned program release
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { InterruptProfile } from "../packages/waffle/core/interrupt-profile.ts"
import { loadWafflify } from "../packages/waffle/interrupt/wafflify-prepare.ts"
import {
  loadWafflifyCompanion,
  WafflifyMemoryError,
} from "../packages/waffle/interrupt/wafflify.ts"
import { threadedFork } from "./wafflify-fork-fixture.ts"

const Group = { TESTS: "tests", PROGRAMS: "programs" } as const
const Outcome = { ACCEPTED: "accepted", REFUSED: "refused", TRAPPED: "trapped" } as const
type Outcome = (typeof Outcome)[keyof typeof Outcome]
type Synthesize = Awaited<ReturnType<typeof loadWafflifyCompanion>>

/** How often one program is built again with a changed byte, and at which lengths it is cut. */
const FORK_CHANGES = 1500
const RECORDED_CHANGES = 4
const RECORDED_CUT_STEP = 7919
const DASH_CHANGES = 500
const BASH_CHANGES = 60
const PROGRAM_CUTS = [0, 7, 31, 200, 5000, 50_000]
const SEED = 0x9e3779b9
/** Fewer than the tests are known to record means that they no longer do. */
const MINIMUM_RECORDED = 400

const interrupt = new URL("../packages/waffle/interrupt/", import.meta.url)
const [page, checked] = await Promise.all(
  ["wafflify.wasm", "wafflify-prepare.wasm"].map((file) =>
    loadWafflifyCompanion(new URL(file, interrupt)),
  ),
)
const totals: Record<Outcome, number> = { accepted: 0, refused: 0, trapped: 0 }

function build(synthesize: Synthesize, program: Uint8Array) {
  try {
    return { outcome: Outcome.ACCEPTED, companion: synthesize(program).bytes }
  } catch (error) {
    if (error instanceof WebAssembly.CompileError) return { outcome: Outcome.REFUSED }
    if (error instanceof WebAssembly.RuntimeError || error instanceof WafflifyMemoryError)
      return { outcome: Outcome.TRAPPED }
    throw error
  }
}

/** Refusal messages may differ: only the preparation build names every proposal. */
function compare(name: string, program: Uint8Array): Outcome {
  const wanted = build(checked!, program)
  const got = build(page!, program)
  const agree = Bun.deepEquals(got, wanted)
  assert.ok(agree, `${name}: ${got.outcome} for a page, ${wanted.outcome} with the full check`)
  totals[got.outcome]++
  return got.outcome
}

function compareChanged(name: string, program: Uint8Array, count: number, from = SEED): void {
  let seed = from
  const next = () => (seed = (Math.imul(seed ^ (seed >>> 15), 0x85ebca6b) + 0x6d2b79f5) >>> 0)
  for (let change = 0; change < count; change++) {
    const copy = program.slice()
    const at = next() % copy.length
    copy[at] = next()
    compare(`${name} with byte ${at} set to ${copy[at]}`, copy)
  }
}

async function compareTests(directory: string): Promise<void> {
  const prepare = await loadWafflify()
  const fork = prepare(threadedFork, InterruptProfile.Supervised).bytes
  assert.equal(compare("threaded fork", fork), Outcome.ACCEPTED)
  compareChanged("threaded fork", fork, FORK_CHANGES)
  const files = readdirSync(directory).toSorted()
  assert.ok(files.length >= MINIMUM_RECORDED, `only ${files.length} programs in ${directory}`)
  for (const [index, file] of files.entries()) {
    const program = readFileSync(join(directory, file))
    compare(file, program)
    compareChanged(file, program, RECORDED_CHANGES, index + 1)
    const cut = (index * RECORDED_CUT_STEP) % program.length
    compare(`${file} cut at ${cut}`, program.subarray(0, cut))
  }
}

async function comparePrograms(): Promise<void> {
  // It imports the whole runtime, which the job that compares the tests' programs has no use for.
  const release = await import("./program-release-smoke.ts")
  const { fetchPinnedCatalog, fetchVerifiedArtifact, findRequiredProgram } = release
  const catalog = await fetchPinnedCatalog()
  const targets = [
    { family: "dash", id: "dash", changes: DASH_CHANGES },
    { family: "bash", id: "bash", changes: BASH_CHANGES },
    { family: "git-wasi", id: "git", changes: 0 },
  ]
  for (const { family, id, changes } of targets) {
    const { artifact } = findRequiredProgram(catalog, family, id)
    const { filename, bytes, sha256 } = artifact
    const program = await fetchVerifiedArtifact(catalog.assetBase + filename, bytes, sha256)
    assert.equal(compare(id, program), Outcome.ACCEPTED)
    for (const cut of PROGRAM_CUTS.concat(program.length - 1))
      compare(`${id} cut at ${cut}`, program.subarray(0, cut))
    compareChanged(id, program, changes)
  }
}

const [group, directory] = process.argv.slice(2)
if (group === Group.TESTS && directory) await compareTests(directory)
else if (group === Group.PROGRAMS) await comparePrograms()
else throw new Error("usage: wafflify-companions.ts tests DIR | programs")
assert.ok(totals.accepted > 0 && totals.refused > 0, JSON.stringify(totals))
console.log(`The page's companions match the checked ones: ${JSON.stringify(totals)}`)
