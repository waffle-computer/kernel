import { execFileSync } from "node:child_process"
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
  ])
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
  if (configured) {
    for (const key of toolKeys.concat(
      "WAFFLE_CLANG",
      "WAFFLE_C_SYSROOT",
      "WAFFLE_LINK_PROFILE",
      "WAFFLE_C_TARGET",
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

function matchesCfg(text: string, cfg: Set<string>) {
  const error = () =>
    new Error(`Cannot evaluate Cargo target ${text}. Remove its linker or rustflags.`)
  let rest = text.trim()
  function take(pattern: RegExp) {
    const match = rest.match(pattern)
    if (!match) throw error()
    rest = rest.slice(match[0].length).trimStart()
    return match[0]
  }
  function expression(): boolean {
    const key = take(/^[A-Za-z_]\w*/)
    if (rest.startsWith("=")) {
      take(/^=/)
      return cfg.has(key + "=" + take(/^"[^"\\]*"/))
    }
    if (!rest.startsWith("(")) return cfg.has(key)
    take(/^\(/)
    const values: boolean[] = []
    while (!rest.startsWith(")")) {
      values.push(expression())
      if (!rest.startsWith(")")) take(/^,/)
    }
    take(/^\)/)
    if (key === "all") return values.every(Boolean)
    if (key === "any") return values.some(Boolean)
    if (key === "not" && values.length === 1) return !values[0]
    throw error()
  }
  take(/^cfg\s*\(/)
  const matched = expression()
  take(/^\)/)
  if (rest) throw error()
  return matched
}

function checkTargets(project: Project, settings: Settings) {
  let cfg: Set<string> | undefined
  for (const [key, entry] of Object.entries(settings.target ?? {})) {
    if (!entry.rustflags?.length && entry.linker === undefined) continue
    if (/^cfg\s*\(/.test(key)) {
      cfg ??= new Set(
        execFileSync(
          project.sdk.rustc,
          ["-Zunstable-options", "--target", project.spec, "--print", "cfg"],
          { env: project.env, encoding: "utf8" },
        )
          .trim()
          .split("\n"),
      )
      if (!matchesCfg(key, cfg)) continue
    } else if (key !== project.options.stem) continue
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
