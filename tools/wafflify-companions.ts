// Builds many companions with the `wafflify.wasm` a page loads, whose output only the browser
// checks. Each has to pass `wafflify validate`, which admits only Wafflify's proposals, and to
// have the bytes the preparation build returns. Both builds have to refuse the same programs.
//
//   WAFFLIFY_COMPANION_INPUTS=DIR cargo test --manifest-path crates/Cargo.toml -p wafflify
//   bun tools/wafflify-companions.ts tests DIR   the programs those tests wrote into DIR
//   bun tools/wafflify-companions.ts programs    dash, Bash and git of the pinned program release
//
// WAFFLIFY_EXECUTABLE names the native tool. Without it, Cargo builds one.
import assert from "node:assert/strict"
import { InterruptProfile } from "../packages/waffle/core/interrupt-profile.ts"
import { loadWafflify } from "../packages/waffle/interrupt/wafflify-prepare.ts"
import { loadWafflifyCompanion } from "../packages/waffle/interrupt/wafflify.ts"
import { wafflifyExecutable } from "./program-wafflify.ts"
import {
  CompanionCheck,
  compareRecorded,
  Kind,
  Outcome,
  readPrograms,
} from "./wafflify-companion-check.ts"
import { threadedFork } from "./wafflify-fork-fixture.ts"

const Group = { TESTS: "tests", PROGRAMS: "programs" } as const

/** How often one program is built again with a changed byte, and at which lengths it is cut. */
const FORK_CHANGES = 1500
const RECORDED_CHANGES = 4
const RECORDED_CUT_STEP = 7919
const DASH_CHANGES = 500
const BASH_CHANGES = 60
const GIT_CHANGES = 10
const PROGRAM_CUTS = [0, 7, 31, 200, 5000, 50_000]
/**
 * The crate's tests recorded 521 programs with a companion when this was written. Far fewer means
 * that they stopped recording them, or that programs which should have a companion are refused.
 */
const MINIMUM_RECORDED = 500

async function compareTests(check: CompanionCheck, directory: string): Promise<void> {
  const prepare = await loadWafflify()
  const fork = prepare(threadedFork, InterruptProfile.Supervised).bytes
  assert.equal(check.compare(Kind.FIXTURE, "threaded fork", fork), Outcome.ACCEPTED)
  check.compareChanged("threaded fork", fork, FORK_CHANGES)
  const programs = readPrograms(directory)
  compareRecorded(check, programs, MINIMUM_RECORDED)
  for (const [index, { name, program }] of programs.entries()) {
    check.compareChanged(name, program, RECORDED_CHANGES, index + 1)
    const cut = (index * RECORDED_CUT_STEP) % program.length
    check.compare(Kind.CUT, `${name} cut at ${cut}`, program.subarray(0, cut))
  }
}

async function comparePrograms(check: CompanionCheck): Promise<void> {
  // It imports the whole runtime, which the job that compares the tests' programs has no use for.
  const release = await import("./program-release-smoke.ts")
  const { fetchPinnedCatalog, fetchVerifiedArtifact, findRequiredProgram } = release
  const catalog = await fetchPinnedCatalog()
  const targets = [
    { family: "dash", id: "dash", changes: DASH_CHANGES },
    { family: "bash", id: "bash", changes: BASH_CHANGES },
    { family: "git-wasi", id: "git", changes: GIT_CHANGES },
  ]
  for (const { family, id, changes } of targets) {
    const { artifact } = findRequiredProgram(catalog, family, id)
    const { filename, bytes, sha256 } = artifact
    const program = await fetchVerifiedArtifact(catalog.assetBase + filename, bytes, sha256)
    assert.equal(check.compare(Kind.RELEASED, id, program), Outcome.ACCEPTED)
    for (const cut of PROGRAM_CUTS.concat(program.length - 1))
      check.compare(Kind.CUT, `${id} cut at ${cut}`, program.subarray(0, cut))
    check.compareChanged(id, program, changes)
  }
}

const interrupt = new URL("../packages/waffle/interrupt/", import.meta.url)
const [page, checked] = await Promise.all(
  ["wafflify.wasm", "wafflify-prepare.wasm"].map((file) =>
    loadWafflifyCompanion(new URL(file, interrupt)),
  ),
)
const check = new CompanionCheck(page!, checked!, wafflifyExecutable())
const [group, directory] = process.argv.slice(2)
if (group === Group.TESTS && directory) await compareTests(check, directory)
else if (group === Group.PROGRAMS) await comparePrograms(check)
else throw new Error("usage: wafflify-companions.ts tests DIR | programs")
console.log("Every companion is valid and matches the checked build's:")
console.table(check.finish())
