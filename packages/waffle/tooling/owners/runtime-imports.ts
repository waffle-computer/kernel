// The guest imports that each handler module registers, read from the module itself.
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { packageRoot } from "./map.ts"

export interface RuntimeImportSite {
  readonly name: string
  readonly at: string
}

async function moduleSites(path: string, symbols: readonly string[]): Promise<RuntimeImportSite[]> {
  const url = `${pathToFileURL(join(packageRoot, path)).href}?owners=${Date.now()}`
  const loaded = (await import(url)) as Record<string, unknown>
  const sites: RuntimeImportSite[] = []
  for (const symbol of symbols) {
    if (!Object.hasOwn(loaded, symbol)) continue
    const raw = loaded[symbol]
    const table = typeof raw === "function" ? (raw as () => unknown)() : raw
    if (typeof table === "object" && table !== null)
      sites.push(
        ...Object.keys(table as Record<string, unknown>).map((name) => ({ name, at: path })),
      )
  }
  return sites
}

/** Reads the actual runtime keys registered by each handler module of a guest-import set. */
export async function runtimeImportHandlers(
  handlers: readonly string[],
  symbols: readonly string[],
): Promise<RuntimeImportSite[]> {
  const sites = await Promise.all(handlers.map((path) => moduleSites(path, symbols)))
  return sites.flat()
}
