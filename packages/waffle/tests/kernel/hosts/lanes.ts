/** Lets programs of the system run behind lanes, as if the page had registered them with an adapter. */
import type { PageAdapter } from "../../../kernel/lane/adapters.ts"
import type { System } from "../../../kernel/page/system.ts"
import { ADAPTERS } from "../adapters/folder.ts"
import { newStat, ROOT_INO } from "../core.ts"

/** Which programs these are, and the addresses of adapters for some of them. */
export interface BehindLanes {
  readonly lanes?: readonly string[]
  readonly adapters?: Readonly<Record<string, string>>
}
const urlOf = (name: string): string => `/${ADAPTERS}/${name}.js`
const NOTHING = urlOf("nothing")
const OWN: Readonly<Record<string, string>> = { jsguest: urlOf("scripts") }

export async function putBehindLanes(
  system: System,
  { lanes: names = [], adapters }: BehindLanes,
): Promise<void> {
  if (names.length === 0) return
  const lanes = await system.openLanes()
  const from: Readonly<Record<string, string>> = { ...OWN, ...adapters }
  const { files, image } = system
  for (const { name, paths } of image.entries) {
    if (!names.includes(name)) continue
    const url = new URL(from[name] ?? NOTHING, location.href).href
    const adapter: PageAdapter = { name, url }
    for (const path of paths) {
      const stat = newStat()
      const errno = await files.patient(() => files.stat(ROOT_INO, path, true, stat))
      if (errno < 0) throw new Error(`${path}: ${errno}`)
      if (!lanes.adapt(stat, adapter)) throw new Error(`no room for ${path}`)
    }
  }
}
