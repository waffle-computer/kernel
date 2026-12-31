/** A page of its own whose later code comes from the test. */
import { type Mock, mock } from "bun:test"
import { unlessAborted } from "../../../../kernel/late/aborts.ts"
import { catalogOf } from "../../../../kernel/page/api/catalog.ts"
import { filesOf } from "../../../../kernel/page/api/files.ts"
import type { Download } from "../../../../kernel/page/api/later.ts"
import * as code from "../../../../kernel/page/api/later/code.ts"
import { readLife } from "../../../../kernel/page/api/life/options.ts"
import { live } from "../../../../kernel/page/api/life/run.ts"
import type { ProgramsOptions } from "../../../../kernel/page/types/programs.ts"
import type { Runtime, RuntimeOptions } from "../../../../runtime.ts"
import { WASM } from "./catalog/world.ts"
import { machineOf } from "./life/machine.ts"

export const offline = new Error("offline")
/** What a call says that waits for code which can't be loaded because of `offline`. */
export const NOT_LOADED = { name: "RuntimeFileError", cause: offline }
export const source = async (): Promise<Uint8Array> => WASM
export const atOnce: Download = async () => code
/** The next load of this script fails. Each load tries twice. */
export const failOnce = <Script>(get: Mock<() => Promise<Script>>): Mock<() => Promise<Script>> =>
  get.mockRejectedValueOnce(offline).mockRejectedValueOnce(offline)
export const settled = (): Promise<void> => Bun.sleep(5)

const ends: (() => Promise<void>)[] = []
/** For the end of each test. */
export async function endPages(): Promise<void> {
  for (const end of ends.splice(0)) await end().catch(() => {})
}
interface PageOptions {
  readonly limitMs?: number
  readonly filesystem?: RuntimeOptions["filesystem"]
  /** Its system starts for as long as the runtime waits for it. */
  readonly isStuck?: boolean
}
export function begin(
  given: Download,
  programs: ProgramsOptions = {},
  { limitMs, filesystem, isStuck = false }: PageOptions = {},
) {
  const download = mock(given)
  const machine = machineOf()
  const options = { programs, filesystem }
  const { page, api } = live(options, readLife(options), {
    start: async (_options, _onError, { signal }) =>
      isStuck ? unlessAborted(new Promise<never>(() => {}), signal) : machine,
    view: undefined,
    onError: () => {},
    leavePage: () => {},
    loadLater: download,
    startLimit: limitMs === undefined ? undefined : { limitMs },
  })
  ends.push(api.dispose)
  // `installPrograms` finds the runtime by its programs.
  const catalog = catalogOf(page, true) as unknown as Catalog
  const { beside } = machine
  return { page, download, end: api.dispose, files: filesOf(page), catalog, beside }
}
type Catalog = ReturnType<typeof catalogOf> & Runtime
