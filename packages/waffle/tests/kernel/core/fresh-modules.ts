/**
 * The commands of `../README.md` for a change of the Rust code, in a copy of this repository: first in a clean checkout that has built
 * nothing yet, and then after an edit. The builds for tests have to be of the build that the run finds in the package.
 * `bun packages/waffle/tests/kernel/core/fresh-modules.ts`. Set `CARGO_TARGET_DIR` to share what other runs compile.
 */
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { SCRATCH } from "../places.ts"
import { CRATES, REPOSITORY } from "./planted.ts"

const PACKAGE = "packages/waffle"
/** Made by the installation. */
const INSTALLED = ["node_modules", `${PACKAGE}/node_modules`]
const BUILD_FILE = "kernel/core/kernel-build.ts"
/** What the runner ends with when nobody has said what it shall run. */
const USAGE = 2
const ONE_CASE = "rename a file onto another"

const scratch = mkdtempSync(join(SCRATCH, "waffle-fresh-modules-"))
process.on("exit", () => rmSync(scratch, { recursive: true }))
const copy = join(scratch, "checkout")
const modules = join(scratch, "modules")
const tools = join(scratch, "tools")
const env = {
  ...process.env,
  // The copy builds for itself, and its run is none of those that count what the tests come to.
  WAFFLE_KERNEL_PREBUILT: undefined,
  LAB_CORE: undefined,
  LAB_REACHED: undefined,
  // A run inside another one has no room there for the paths of its sockets. It finds a short place and cleans up by itself.
  STORAGE_SCRATCH_ROOT: undefined,
  CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR ?? join(scratch, "target"),
  LAB_CORE_MODULES: modules,
}

/** All that Git knows or would add, so nothing that a build has made. */
function copyCheckout(): void {
  const { stdout } = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: REPOSITORY },
  )
  const files = stdout.toString().split("\0").filter(Boolean)
  for (const file of files) {
    if (!existsSync(join(REPOSITORY, file))) continue
    mkdirSync(dirname(join(copy, file)), { recursive: true })
    cpSync(join(REPOSITORY, file), join(copy, file))
  }
  for (const folder of INSTALLED) symlinkSync(join(REPOSITORY, folder), join(copy, folder))
}
interface Ended {
  readonly code: number | null
  readonly said: string
}
function bun(args: readonly string[], more: Readonly<Record<string, string>> = {}): Ended {
  const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath].concat(args), {
    cwd: join(copy, PACKAGE),
    env: { ...env, ...more },
  })
  return { code: exitCode, said: `${stdout}${stderr}` }
}
/** Ends this script with what was said when it isn't right. */
function check(what: string, isRight: boolean, { code, said }: Ended): void {
  console.log(`${isRight ? "ok" : "WRONG"}: ${what}`)
  if (isRight) return
  console.log(`It ended with ${code}\n${said}`)
  process.exit(1)
}
const isBuilt = (): boolean => existsSync(join(copy, PACKAGE, BUILD_FILE))
const forgetBuild = (): void => rmSync(join(copy, PACKAGE, BUILD_FILE))

/** Each of them loads the page's code, which imports a file that only a build makes. */
function startBeforeBuild(): void {
  check("the copy has no build yet", !isBuilt(), { code: null, said: BUILD_FILE })
  const runner = bun(["tests/kernel/run.ts"])
  check("the runner starts before any build", runner.code === USAGE && isBuilt(), runner)
  forgetBuild()
  const asked = join(scratch, "asked")
  const cargo = join(tools, "cargo")
  mkdirSync(tools)
  const bare = bun(["scripts/build-kernel.ts", modules], { PATH: tools })
  const isTold = bare.code !== 0 && bare.said.includes("Cargo was not found. Run bin/setup")
  check("without Cargo the build says what to install", isTold && !isBuilt(), bare)
  // The writer builds before it does anything else. This Cargo only leaves a note that it was asked.
  writeFileSync(cargo, `#!/bin/sh\n: >'${asked}'\nexit 1\n`, { mode: 0o755 })
  const writer = bun(["tests/kernel/compare/write-answers.ts", ONE_CASE], {
    PATH: `${tools}:${process.env.PATH}`,
  })
  check("the writer of answers comes to its build", existsSync(asked), writer)
  forgetBuild()
}
/** As somebody does who has changed the core and wants to see one case. */
function buildAndRun(when: string): void {
  const built = bun(["scripts/build-kernel.ts", modules])
  check(`the builds for tests are made ${when}`, built.code === 0, built)
  const ran = bun(["tests/kernel/run.ts", "written", "bun", ONE_CASE])
  check(`the run takes them ${when}`, ran.code === 0, ran)
}

copyCheckout()
startBeforeBuild()
buildAndRun("in a clean checkout")
appendFileSync(join(copy, CRATES, "core/src/calls.rs"), "// Another input, and the same code.\n")
buildAndRun("after an edit")
