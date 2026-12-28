/** The kernels that are compared, each built from its own commit. */
import { cp, mkdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import { runOwned } from "../../../scripts/owned-command.ts"
import { Core, coreNamed } from "../core/builds.ts"
import { Kernel } from "../runner/names.ts"
import { checkOut } from "../runner/commits.ts"
import { REPOSITORY } from "../runner/places.ts"
import { planned } from "../runner/plan.ts"
import { ran } from "../runner/ran.ts"
import { buildSite, mustAskForRust, siteOf, type Site } from "../runner/sites.ts"

/** Instead of a commit: this checkout as it is, with what nobody has committed. */
export const HERE = "here"

/** A commit, `HERE`, or today's kernel, which has the name that the runner gives it. */
export interface Side {
  readonly name: string
  readonly kernel: Kernel
  readonly site: Site
  /** `LAB_CORE=rust` gives both sides the core in Rust, each its own. */
  readonly isInRust: boolean
  /** Has its site, shared by the browsers of this run. */
  readonly folder: string
}
const PACKAGE_IN = "packages/waffle"
const MODULES = ["node_modules", `${PACKAGE_IN}/node_modules`]
/** Made by the installation, and in no commit. */
const WAFFLIFY = `${PACKAGE_IN}/interrupt/wafflify.wasm`

function sideOf(name: string, folder: string): Side {
  const kernel = name === Kernel.Today ? Kernel.Today : Kernel.New
  const isInRust = kernel === Kernel.New && coreNamed(process.env.LAB_CORE) === Core.RUST
  return { name, kernel, site: siteOf(kernel), isInRust, folder }
}

/** Own the whole checkout, including its version of the site builder and any Cargo children. */
export async function buildSide(name: string, at: string, signal: AbortSignal): Promise<Side> {
  await runOwned([process.execPath, import.meta.path, name, at], { signal, isolatedGroup: true })
  return sideOf(name, at)
}

if (import.meta.main) await build(sideOf(process.argv[2]!, process.argv[3]!))

async function build(side: Side): Promise<void> {
  const { name, folder: at, isInRust } = side
  const out = planned.site(at, side.site)
  await mkdir(at, { recursive: true })
  if (name === HERE || name === Kernel.Today) {
    const modules = isInRust ? await buildCore(REPOSITORY, at) : undefined
    return buildSite(side.site, out, { modules })
  }
  const theirs = join(at, "checkout")
  await checkOut(name, theirs)
  await install(theirs)
  const { buildSite: buildCheckout } = (await import(
    join(theirs, PACKAGE_IN, "tests/kernel/runner/sites.ts")
  )) as { buildSite: typeof buildSite }
  if (!isInRust) return buildCheckout(side.site, out)
  await buildCheckout(side.site, out, { modules: await buildCore(theirs, at) })
  await mustAskForRust(out)
}
/** The core in Rust of a checkout. Answers the folder with it. */
async function buildCore(checkout: string, at: string): Promise<string> {
  const modules = join(at, "modules")
  await ran([process.execPath, join(checkout, PACKAGE_IN, "scripts/build-kernel.ts"), modules], {
    CARGO_TARGET_DIR: join(at, "crates"),
  })
  return modules
}
/** Kernels of one comparison are close, so what is installed here is right for them too. */
async function install(to: string): Promise<void> {
  for (const path of MODULES) await symlink(join(REPOSITORY, path), join(to, path))
  await cp(join(REPOSITORY, WAFFLIFY), join(to, WAFFLIFY))
}
export const isToday = ({ kernel }: Side): boolean => kernel === Kernel.Today
