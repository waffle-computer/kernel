/** Shells whose copies for `fork` come in two files: each function in turn is missing from the first one. */
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import type { ForkList } from "../../../../../lab/combined/packed.ts"
import { When } from "../runner/names.ts"
import { LAB, PACKAGE, REPOSITORY } from "../runner/places.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { type ForkCase, forkCases } from "./fork-cases.ts"
import { ForkPage, Program } from "./fork-page.ts"

const LIMIT_MS = 120_000
const filesIn = (folder: string): string => join(folder, "fork-copies")

/** The tool that splits the copies is written in Rust. */
async function build(folder: string): Promise<void> {
  const target = join(REPOSITORY, ".build/fork-modules")
  const manifest = join(LAB, "programs/fork-modules/Cargo.toml")
  await ran(["cargo", "build", "--release", "--locked", "--manifest-path", manifest], {
    CARGO_TARGET_DIR: target,
  })
  const scratch = join(folder, "fork-scratch")
  await mkdir(scratch)
  const script = join(PACKAGE, "tests/kernel/runner/fork-copies.ts")
  await ran([process.execPath, script, filesIn(folder)], {
    LAB_FORK_TOOL: join(target, "release/fork-modules"),
    LAB_SCRATCH: scratch,
  })
}
async function ran(command: readonly string[], env: Readonly<Record<string, string>>) {
  const child = Bun.spawn(Array.from(command), {
    env: { ...process.env, ...env },
    stdout: "ignore",
    stderr: "pipe",
  })
  const errors = await new Response(child.stderr).text()
  if ((await child.exited) !== 0) throw new Error(`${command.join(" ")}\n${errors}`)
}

async function allCases(): Promise<ForkCase[]> {
  const cases: ForkCase[] = []
  for (const program of Object.values(Program)) {
    const list = await Bun.file(join(LAB, "programs/fork-lists", `${program}.json`)).json()
    const { functions } = list as ForkList
    cases.push(...forkCases(program, functions, false), ...forkCases(program, functions, true))
  }
  return cases
}
async function forks(run: TestRun): Promise<void> {
  const chosen = run.choose(shareOf(run, await allCases()))
  if (chosen.length === 0) return
  const page = await ForkPage.open(run, filesIn(run.plan.folder))
  for (const { name, work } of chosen) await page.page.test(name, () => work(page), LIMIT_MS)
}
const suite: Suite = {
  about: "Shells whose copies for fork are missing, late or from another build",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: shares(8),
  limitMs: 10 * MINUTE_MS,
  when: When.Night,
  site: () => Site.New,
  build,
  run: forks,
}
export default suite
