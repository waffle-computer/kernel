/** The kernels that are compared, each built from its own commit. */
import { cp, mkdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import { Kernel } from "../runner/names.ts"
import { checkOut } from "../runner/commits.ts"
import { REPOSITORY } from "../runner/places.ts"
import { planned } from "../runner/plan.ts"
import { buildSite, siteOf, type Site } from "../runner/sites.ts"

/** Instead of a commit: this checkout as it is, with what nobody has committed. */
export const HERE = "here"

/** A commit, `HERE`, or today's kernel, which has the name that the runner gives it. */
export interface Side {
  readonly name: string
  readonly kernel: Kernel
  readonly site: Site
  /** Has its site, and the profile of its browser. */
  readonly folder: string
}
const PACKAGE_IN = "packages/waffle"
const MODULES = ["node_modules", `${PACKAGE_IN}/node_modules`]
/** Made by the installation, and in no commit. */
const WAFFLIFY = `${PACKAGE_IN}/interrupt/wafflify.wasm`

export async function buildSide(name: string, at: string): Promise<Side> {
  const kernel = name === Kernel.Today ? Kernel.Today : Kernel.New
  const side = { name, kernel, site: siteOf(kernel), folder: at }
  const out = planned.site(at, side.site)
  await mkdir(at, { recursive: true })
  if (name === HERE || name === Kernel.Today) {
    await buildSite(side.site, out)
    return side
  }
  const theirs = join(at, "checkout")
  await checkOut(name, theirs)
  await install(theirs)
  const { buildSite: build } = (await import(
    join(theirs, PACKAGE_IN, "tests/kernel/runner/sites.ts")
  )) as { buildSite: typeof buildSite }
  await build(side.site, out)
  return side
}
/** Kernels of one comparison are close, so what is installed here is right for them too. */
async function install(to: string): Promise<void> {
  for (const path of MODULES) await symlink(join(REPOSITORY, path), join(to, path))
  await cp(join(REPOSITORY, WAFFLIFY), join(to, WAFFLIFY))
}
export const isToday = ({ kernel }: Side): boolean => kernel === Kernel.Today
