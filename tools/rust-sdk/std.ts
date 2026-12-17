import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { WasiTarget } from "../wasi-libc-install.ts"
import { build } from "./build.ts"
import { install } from "./install.ts"
import { stageLibrary } from "./library.ts"
import { Profile } from "./link.ts"
import { profiles as targets } from "./target.ts"

export const profiles = ["debug", "release"] as const

interface Command {
  readonly project: string
  readonly bin: string
  readonly profile: (typeof profiles)[number]
  readonly requiredImports?: readonly string[]
}

/** `signal` is the test's deadline. Every build from the returned request runs under it. */
export async function fixture(directory: string, target: WasiTarget, signal: AbortSignal) {
  const executable =
    process.env.WAFFLE_TEST_HOST ?? (await install(join(directory, "host"), signal))
  const sdk = await stageLibrary(false, signal)
  return {
    executable,
    sdk,
    signal,
    targetDirectory: join(directory, "target"),
    args: ["--locked", "--target", targets[target].stem],
  }
}

export async function commandBytes(request: Parameters<typeof build>[0]) {
  const paths = await build(request)
  assert.equal(paths.length, 1)
  return new Uint8Array(await readFile(paths[0]))
}

export async function stdFixture(directory: string, target: WasiTarget, signal: AbortSignal) {
  const base = await fixture(directory, target, signal)
  return ({ project, bin, profile, requiredImports }: Command) => {
    const args = base.args.concat("--bin", bin)
    if (profile === "release") args.push("--release")
    return commandBytes({
      ...base,
      args,
      cwd: join(import.meta.dir, project),
      profile: Profile.Std,
      requiredImports,
    })
  }
}
