/** Which programs this page's system has, as its server says. */
import type { ProgramRow } from "../late/start-names.ts"
import { fetchJson, type Load } from "./runtime-files.ts"

const MANIFEST = "/programs/manifest.json"

/** The addresses in them are absolute. */
export async function programRows(load: Load): Promise<readonly ProgramRow[]> {
  const { programs } = (await load(fetchJson, MANIFEST)) as { programs: readonly ProgramRow[] }
  return programs.map(({ copies, ...row }) => (copies ? { ...row, copies: resolved(copies) } : row))
}
function resolved(copies: readonly string[]): readonly string[] {
  const manifest = new URL(MANIFEST, location.href)
  return copies.map((address) => new URL(address, manifest).href)
}
