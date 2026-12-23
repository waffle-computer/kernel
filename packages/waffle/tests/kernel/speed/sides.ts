/** The kernels that are compared, each built from its own commit. */
import { cp, mkdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import { Kernel } from "../runner/names.ts"
import { REPOSITORY } from "../runner/places.ts"
import { planned } from "../runner/plan.ts"
import { buildSite, siteOf, type Site } from "../runner/sites.ts"

/** Instead of a commit: this checkout as it is, with what nobody has committed. */
export const HERE = "here"

/** A commit, `HERE`, or today's kernel of this checkout, which has the name that the runner gives it. */
export interface Side {
  readonly name: string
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
  const side = { name, site: siteOf(kernel), folder: at }
  const out = planned.site(at, side.site)
  await mkdir(at, { recursive: true })
  if (name === HERE || name === Kernel.Today) {
    await buildSite(side.site, out)
    return side
  }
  const theirs = join(at, "checkout")
  await checkOut(name, theirs)
  const { buildSite: build } = (await import(
    join(theirs, PACKAGE_IN, "tests/kernel/runner/sites.ts")
  )) as { buildSite: typeof buildSite }
  await build(side.site, out)
  return side
}
async function checkOut(commit: string, to: string): Promise<void> {
  await mkdir(to)
  const got = await Bun.$`git -C ${REPOSITORY} archive ${commit} | tar -x -C ${to}`
    .nothrow()
    .quiet()
  if (!(await Bun.file(join(to, "package.json")).exists()))
    throw new Error(`cannot get the commit ${commit}: ${got.stderr.toString().trim()}`)
  for (const path of MODULES) await symlink(join(REPOSITORY, path), join(to, path))
  await cp(join(REPOSITORY, WAFFLIFY), join(to, WAFFLIFY))
}
export const isToday = ({ name }: Side): boolean => name === Kernel.Today
