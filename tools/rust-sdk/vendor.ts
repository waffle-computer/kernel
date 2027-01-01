import { isAbsolute, join, parse, sep } from "node:path"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"

interface Vendoring {
  /** How Cargo is started. */
  readonly cargo: readonly string[]
  /** The folder whose `Cargo.lock` names the crates. */
  readonly project: string
  /** Where the crates go. */
  readonly directory: string
  readonly offline: boolean
  readonly hasVersionedDirs: boolean
  readonly env: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
}

/**
 * A relative home counts from the caller's folder, wherever Cargo runs. The path isn't shortened:
 * `..` after a symbolic link leads somewhere else than without the link.
 */
function withAbsoluteHomes(env: NodeJS.ProcessEnv) {
  const homes = ["CARGO_HOME", "RUSTUP_HOME"].flatMap((key) => {
    const path = env[key]
    return path && !isAbsolute(path) ? [[key, process.cwd() + sep + path]] : []
  })
  return { ...env, ...Object.fromEntries(homes) }
}

/**
 * Copies the crates of a lockfile. Offline, they may come from an archive that the config in
 * Cargo's home names instead of crates.io. Cargo also reads the config of every folder above the
 * one it runs in, and a project around the SDK may replace crates.io with its own crates only. So
 * it runs in the root folder then.
 */
export async function vendorCrates(options: Vendoring) {
  const { project, signal } = options
  const args = options.cargo.concat("vendor", "--locked", "--quiet")
  args.push("--manifest-path", join(project, "Cargo.toml"))
  if (options.hasVersionedDirs) args.push("--versioned-dirs")
  if (options.offline) args.push("--offline", "--respect-source-config")
  const cwd = options.offline ? parse(project).root : project
  await runOwned(args.concat(options.directory), {
    cwd,
    env: withAbsoluteHomes(options.env),
    signal,
  })
}
