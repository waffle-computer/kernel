// What the tests build with the pinned Go: for Waffle with and without its overlay, and for this
// computer.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { runOwned } from "../../../packages/waffle/scripts/owned-command.ts"
import { goBuildEnvironment, installGo, type GoSdk } from "../sdk.ts"

const directory = resolve(import.meta.dir, "../../../.build/go-sdk")
/** Generous: a first build compiles the whole library. */
const BUILD_CAP_MS = 600_000

export const Library = { Waffle: "waffle", Plain: "plain" } as const
type Library = (typeof Library)[keyof typeof Library]

/** Go's own tests, without the lines that skip on `wasip1` what is about rights and owners. */
const GO_TESTS_PATCH = join(import.meta.dir, "go-tests.patch")

export const sdk = await installGo({ directory })

type Replacements = Record<string, string>
const replacements = (overlay: string): Replacements =>
  JSON.parse(readFileSync(overlay, "utf8")).Replace

/** The files of Go's own tests that the patch changes, by the file they replace. */
async function changedTests(scratch: string): Promise<Replacements> {
  const patch = readFileSync(GO_TESTS_PATCH, "utf8")
  const paths = Array.from(patch.matchAll(/^\+\+\+ b\/(.+)$/gm), ([, path]) => path!)
  const root = join(scratch, "changed-tests")
  for (const path of paths) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    cpSync(join(sdk.goroot, "src", path), join(root, path))
  }
  const env = { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: scratch }
  await runOwned(["git", "apply", GO_TESTS_PATCH], { cwd: root, env })
  return Object.fromEntries(paths.map((path) => [join(sdk.goroot, "src", path), join(root, path)]))
}

/** The toolchain with an overlay that has the changed tests, and the library as `library` says. */
export async function withChangedTests(scratch: string, library: Library): Promise<GoSdk> {
  const own = library === Library.Waffle ? replacements(sdk.overlay) : {}
  const overlay = join(scratch, `${library}.json`)
  const Replace = { ...own, ...(await changedTests(scratch)) }
  writeFileSync(overlay, JSON.stringify({ Replace }))
  return { goroot: sdk.goroot, overlay }
}

/** The official toolchain with nothing replaced. */
export function plainGo(scratch: string): GoSdk {
  const overlay = join(scratch, "nothing.json")
  writeFileSync(overlay, JSON.stringify({ Replace: {} }))
  return { goroot: sdk.goroot, overlay }
}

const go = (args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> =>
  runOwned([join(sdk.goroot, "bin/go")].concat(args), { cwd, env, timeoutMs: BUILD_CAP_MS })

export async function buildForWaffle(
  toolchain: GoSdk,
  args: string[],
  { cwd, output }: { cwd: string; output: string },
): Promise<Uint8Array<ArrayBuffer>> {
  await go(args.concat("-o", output, "."), cwd, goBuildEnvironment(toolchain))
  return new Uint8Array(readFileSync(output))
}

export const buildForThisComputer = (cwd: string, output: string): Promise<void> =>
  go(["build", "-o", output, "."], cwd, {
    ...process.env,
    GOROOT: sdk.goroot,
    GOTOOLCHAIN: "local",
    GOENV: "off",
    GOFLAGS: "",
  })
