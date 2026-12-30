/** Which programs this page's system has, as its server says. */
import type { ProgramRow } from "../late/start-names.ts"
import { fetchJson, type Load } from "./runtime-files.ts"

/** The addresses in them are absolute. Without a list there are none. */
export async function programRows(
  load: Load,
  manifest: string | undefined,
  get = fetchJson,
): Promise<readonly ProgramRow[]> {
  if (manifest === undefined) return []
  const { programs } = (await load(get, manifest)) as { programs: readonly ProgramRow[] }
  return programs.map(({ copies, ...row }) =>
    copies ? { ...row, copies: copies.map((address) => besides(manifest, address)) } : row,
  )
}
/** Where a file is that the manifest names. */
export const besides = (manifest: string, address: string): string =>
  new URL(address, manifest).href
