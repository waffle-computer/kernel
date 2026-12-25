/** Which programs this page's system has, as its server says. */
import type { ProgramRow } from "../late/start-names.ts"
import { fetchJson, type Load } from "./runtime-files.ts"

export async function programRows(load: Load): Promise<readonly ProgramRow[]> {
  const { programs } = (await load(fetchJson, "/programs/manifest.json")) as {
    programs: readonly ProgramRow[]
  }
  return programs
}
