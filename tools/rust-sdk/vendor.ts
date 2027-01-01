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
 * Copies the crates of a lockfile. Offline, they may come from an archive that Cargo's config names
 * instead of crates.io. Online they don't: a project around the SDK may have such a config for its
 * own crates, which lacks the SDK's.
 */
export async function vendorCrates(options: Vendoring) {
  const args = options.cargo.concat("vendor", "--locked", "--quiet")
  if (options.hasVersionedDirs) args.push("--versioned-dirs")
  if (options.offline) args.push("--offline", "--respect-source-config")
  const { project: cwd, env, signal } = options
  await runOwned(args.concat(options.directory), { cwd, env, signal })
}
