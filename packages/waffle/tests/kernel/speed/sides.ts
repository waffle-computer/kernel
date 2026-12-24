/** The kernels that are compared, each built from its own commit. */
import { cp, mkdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import { Core, coreNamed } from "../core/builds.ts"
import { ran } from "../runner/fork-tool.ts"
import { Kernel } from "../runner/names.ts"
import { checkOut } from "../runner/commits.ts"
import { REPOSITORY } from "../runner/places.ts"
import { planned } from "../runner/plan.ts"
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
  /** Has its site, and the profile of its browser. */
  readonly folder: string
}
const PACKAGE_IN = "packages/waffle"
const MODULES = ["node_modules", `${PACKAGE_IN}/node_modules`]
/** Made by the installation, and in no commit. */
const WAFFLIFY = `${PACKAGE_IN}/interrupt/wafflify.wasm`

export async function buildSide(name: string, at: string): Promise<Side> {
  const kernel = name === Kernel.Today ? Kernel.Today : Kernel.New
  const isInRust = kernel === Kernel.New && coreNamed(process.env.LAB_CORE) === Core.RUST
  const side = { name, kernel, site: siteOf(kernel), isInRust, folder: at }
  const out = planned.site(at, side.site)
  await mkdir(at, { recursive: true })
  if (name === HERE || name === Kernel.Today) {
    const modules = isInRust ? await buildCore(REPOSITORY, at) : undefined
    await buildSite(side.site, out, { modules })
    return side
  }
  const theirs = join(at, "checkout")
  await checkOut(name, theirs)
  await install(theirs)
  const { buildSite: build } = (await import(
    join(theirs, PACKAGE_IN, "tests/kernel/runner/sites.ts")
  )) as { buildSite: typeof buildSite }
  if (!isInRust) {
    await build(side.site, out)
    return side
  }
  await build(side.site, out, { modules: await buildCore(theirs, at) })
  await mustAskForRust(out)
  return side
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
