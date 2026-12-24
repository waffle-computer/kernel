/** Lets programs of the system run behind lanes, as if the page had registered them with an adapter. */
import type { PageAdapter } from "../../../kernel/lane/adapters.ts"
import type { System } from "../../../kernel/page/system.ts"
import { ADAPTERS } from "../adapters/folder.ts"
import { newStat, ROOT_INO } from "../core.ts"

const adapterAt = (name: string): PageAdapter => ({
  name,
  url: new URL(`/${ADAPTERS}/${name}.js`, location.href).href,
})
const NOTHING = adapterAt("nothing")
const OWN: Readonly<Record<string, PageAdapter>> = { jsguest: adapterAt("scripts") }

export async function putBehindLanes(system: System, names: readonly string[]): Promise<void> {
  if (names.length === 0) return
  const lanes = await system.openLanes()
  const { files, image } = system
  for (const { name, paths } of image.entries) {
    if (!names.includes(name)) continue
    for (const path of paths) {
      const stat = newStat()
      const errno = await files.patient(() => files.stat(ROOT_INO, path, true, stat))
      if (errno < 0) throw new Error(`${path}: ${errno}`)
      if (!lanes.adapt(stat, OWN[name] ?? NOTHING)) throw new Error(`no room for ${path}`)
    }
  }
}
