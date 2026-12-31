/** Lets programs of the system run behind lanes, as if the page had registered them. Those with the same module have one adapter. */
import type { PageAdapter } from "../../../kernel/lane/adapters.ts"
import type { System } from "../../../kernel/page/system.ts"
import { adapterPathOf } from "../adapters/folder.ts"
import { newStat, ROOT_INO } from "../../../kernel/tables/files.ts"

/** Which programs these are, and the addresses of adapters for some of them. */
export interface BehindLanes {
  readonly lanes?: readonly string[]
  readonly adapters?: Readonly<Record<string, string>>
}

export async function putBehindLanes(
  system: System,
  { lanes: names = [], adapters = {} }: BehindLanes,
): Promise<void> {
  if (names.length === 0) return
  const lanes = await system.openLanes()
  const known = new Map<string, PageAdapter>()
  const { image } = system
  // The adapter needs the version of the contents as well as the inode.
  const files = system.files.inRust ? system.files.inRust.placesOf(system.files) : system.files
  for (const { name, paths } of image.entries) {
    if (!names.includes(name)) continue
    const { href: url } = new URL(adapters[name] ?? adapterPathOf(name), location.href)
    const adapter = known.get(url) ?? { name: url, url }
    known.set(url, adapter)
    for (const path of paths) {
      const stat = newStat()
      const errno = await files.patient(() => files.stat(ROOT_INO, path, true, stat))
      if (errno !== 0) throw new Error(`${path}: ${errno}`)
      if (!lanes.adapt(stat, adapter)) throw new Error(`no room for ${path}`)
    }
  }
}
