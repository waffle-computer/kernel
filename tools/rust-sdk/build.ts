import { join } from "node:path"
import { compile } from "./artifacts.ts"
import type { Project } from "./cargo.ts"
import { validateConfig } from "./config.ts"
import { cleanEnvironment } from "./environment.ts"
import { stageLibrary, type Library } from "./library.ts"
import { linkEnvironment, Profile, type Link } from "./link.ts"
import { libcOverride } from "./metadata.ts"
import { selection } from "./options.ts"
import { platforms } from "./platform.ts"

interface Request extends Link {
  cwd: string
  args: readonly string[]
  signal?: AbortSignal
  sdk?: Library
  targetDirectory?: string
  requiredImports?: readonly string[]
  diagnostics?: (text: string) => void
}

export async function resolveProject(request: Request) {
  const { cwd, signal, diagnostics, targetDirectory } = request
  const options = selection(request.args)
  const sdk = request.sdk ?? (await stageLibrary(options.offline, signal))
  const spec = join(sdk.directory, options.stem + ".json")
  const env: NodeJS.ProcessEnv = { ...cleanEnvironment(), RUSTC: sdk.rustc }
  if (targetDirectory) env.CARGO_TARGET_DIR = targetDirectory
  const project: Project = {
    cwd,
    env,
    sdk,
    spec,
    options,
    signal,
    diagnostics,
    platforms: platforms(sdk, env, spec, options),
  }
  await validateConfig(project)
  const { environment, inputs } = await linkEnvironment(project, request)
  project.env = environment
  const override = await libcOverride(project)
  const library =
    request.profile === Profile.Std
      ? ["-Zbuild-std=std,panic_abort", "-Zbuild-std-features="]
      : ["-Zbuild-std=core"]
  const args = ["-Zjson-target-spec"].concat(
    library,
    "build",
    override,
    "--target",
    spec,
    `--message-format=${options.diagnostics.value}`,
    options.build,
  )
  return { project, args, inputs }
}

export async function build(request: Request) {
  const { project, args } = await resolveProject(request)
  return compile(project, args, request.requiredImports)
}
