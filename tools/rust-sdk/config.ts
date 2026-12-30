import { cargoTargetVariables } from "../program-build-tools.ts"
import { cargo, type Project } from "./cargo.ts"
import { toolKeys } from "./environment.ts"

interface Settings {
  env?: Record<string, string | { value: string; force?: boolean }>
  build?: { rustflags?: string | string[] }
  target?: Record<string, { rustflags?: string | string[]; linker?: string }>
  unstable?: { "build-std"?: unknown; "build-std-features"?: unknown }
  paths?: string[]
  patch?: Record<string, Record<string, unknown>>
}

function reject(key: string): never {
  throw new Error(
    `Remove ${key} from the environment or Cargo configuration. Waffle owns this setting.`,
  )
}

export function cppVariables(target: string) {
  return {
    cxx: `CXX_${target}`,
    flags: `CXXFLAGS_${target}`,
    stdlib: `CXXSTDLIB_${target}`,
    ranlib: `RANLIB_${target}`,
  }
}

function checkEnvironment(
  stem: string,
  env: Settings["env"] | NodeJS.ProcessEnv,
  configured: boolean,
) {
  const names = cargoTargetVariables(stem)
  const flags = new Set([
    "RUSTFLAGS",
    "CARGO_ENCODED_RUSTFLAGS",
    "CARGO_BUILD_RUSTFLAGS",
    names.rustflags,
    // Clang searches these directories before the selected sysroot's headers.
    "CPATH",
    "C_INCLUDE_PATH",
    "CPLUS_INCLUDE_PATH",
  ])
  // cc-rs appends these to the per-target flags, even when a compiler is pinned.
  for (const name of ["CFLAGS", "CXXFLAGS", "ARFLAGS", "RANLIBFLAGS"]) {
    flags.add(name)
    flags.add(`TARGET_${name}`)
  }
  const tools = new Set([
    names.linker,
    names.ar,
    names.cc,
    names.cflags,
    `CC_${stem}`,
    `AR_${stem}`,
    `CFLAGS_${stem}`,
    "CARGO_UNSTABLE_BUILD_STD",
    "CARGO_UNSTABLE_BUILD_STD_FEATURES",
  ])
  for (const target of [stem, stem.replaceAll("-", "_")]) {
    for (const name of Object.values(cppVariables(target))) tools.add(name)
    tools.add(`ARFLAGS_${target}`)
    tools.add(`RANLIBFLAGS_${target}`)
  }
  if (configured) {
    for (const key of toolKeys.concat(
      "WAFFLE_CLANG",
      "WAFFLE_C_SYSROOT",
      "WAFFLE_LINK_PROFILE",
      "WAFFLE_C_TARGET",
      "WAFFLE_CPP",
      "CC_SHELL_ESCAPED_FLAGS",
      "WAFFLE_LIBC_SOURCE",
      "WASI_SDK_PATH",
    ))
      tools.add(key)
  }
  for (const [key, entry] of Object.entries(env ?? {})) {
    const value = typeof entry === "string" ? entry : entry?.value
    const forced = typeof entry === "object" && entry.force
    if (tools.has(key) || (flags.has(key) && (value || forced)))
      reject(configured ? `env.${key}` : key)
  }
}

function checkTargets(project: Project, settings: Settings) {
  for (const [key, entry] of Object.entries(settings.target ?? {})) {
    if (!entry.rustflags?.length && entry.linker === undefined) continue
    if (!project.platforms.guest(key)) continue
    reject(`target.${key}.${entry.linker === undefined ? "rustflags" : "linker"}`)
  }
}

export async function validateConfig(project: Project) {
  const { stem, config } = project.options
  checkEnvironment(stem, process.env, false)
  const settings: Settings = JSON.parse(
    await cargo(
      project,
      ["-Zunstable-options", "config", "get", "--format=json-value"].concat(config),
      { diagnosticsOnFailureOnly: true },
    ),
  )
  checkEnvironment(stem, settings.env, true)
  if (settings.build?.rustflags?.length) reject("build.rustflags")
  if (settings.unstable?.["build-std"] !== undefined) reject("unstable.build-std")
  if (settings.unstable?.["build-std-features"] !== undefined) reject("unstable.build-std-features")
  if (settings.paths?.length) reject("paths")
  if (settings.patch?.["crates-io"]?.libc) reject("patch.crates-io.libc")
  checkTargets(project, settings)
}
