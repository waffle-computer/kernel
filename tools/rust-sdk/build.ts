import { join } from "node:path"
import { compile } from "./artifacts.ts"
import { cargo, type Project } from "./cargo.ts"
import { validateConfig } from "./config.ts"
import { cleanEnvironment } from "./environment.ts"
import { clippy, stageLibrary, type Library } from "./library.ts"
import { linkEnvironment, Profile, type Link } from "./link.ts"
import { libcOverride } from "./metadata.ts"
import { selection } from "./options.ts"
import { platforms } from "./platform.ts"

export const Command = { Build: "build", Clippy: "clippy", Tree: "tree" } as const
type Command = (typeof Command)[keyof typeof Command]

interface Request extends Link {
  cwd: string
  args: readonly string[]
  signal?: AbortSignal
  sdk?: Library
  targetDirectory?: string
  requiredImports?: readonly string[]
  diagnostics?: (text: string) => void
}

const edge = { dev: "dev", noDev: "no-dev", all: "all", normal: "normal", build: "build" } as const

function treeIncludesDev(edges: readonly string[]) {
  if (edges.includes(edge.noDev)) return false
  if (edges.includes(edge.dev) || edges.includes(edge.all)) return true
  return !edges.includes(edge.normal) && !edges.includes(edge.build)
}

export async function resolveProject(request: Request, command: Command = Command.Build) {
  const { cwd, signal, diagnostics, targetDirectory } = request
  const options = selection(request.args)
  if (command === Command.Tree) options.development = treeIncludesDev(options.edges)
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
  const link = command === Command.Tree ? undefined : await linkEnvironment(project, request)
  if (link) project.env = link.environment
  const override = await libcOverride(project)
  const args = [command, "-Zjson-target-spec"].concat(override, "--target", spec)
  if (link) {
    if (request.profile === Profile.Std)
      args.push("-Zbuild-std=std,panic_abort", "-Zbuild-std-features=")
    else args.push("-Zbuild-std=core")
    args.push(`--message-format=${options.diagnostics.value}`)
  }
  return { project, args: args.concat(options.build), inputs: link?.inputs }
}

export async function build(request: Request) {
  const { project, args } = await resolveProject(request)
  return compile(project, args, request.requiredImports)
}

export async function inspect(
  request: Request,
  command: typeof Command.Clippy | typeof Command.Tree,
) {
  const { project, args } = await resolveProject(request, command)
  let program = project.sdk.cargo
  if (command === Command.Clippy) {
    project.env.CARGO = project.sdk.cargo
    delete project.env.SYSROOT
    program = clippy(project.sdk, project.env)
  }
  const write = command === Command.Tree || project.options.diagnostics.json
  await cargo(project, args, {
    program,
    onStdout: (chunk) => {
      if (write) process.stdout.write(chunk)
    },
  })
}
