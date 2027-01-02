/** A system on real tables that has no Workers. Its files work, and a program that starts in it waits for good. */
import { Making, type Order } from "../../../../../kernel/core/making.ts"
import { SystemImage } from "../../../../../kernel/late/system-image.ts"
import type { Machine } from "../../../../../kernel/page/api/page.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import type { Beside } from "../../beside.ts"
import { emptyPage } from "../../page-store.ts"
import { NO_END } from "../start-later.ts"

const FOLDERS: readonly Order[] = ["/bin", "/dev", "/etc", "/tmp"].map((path) => ({
  kind: Making.DIRECTORY,
  path,
}))

/** What starts programs or helps them, on a page that has nobody who runs one. */
export const WITHOUT_WORKERS = {
  serveGraphics: () => {},
  dropGraphics: () => {},
  compileAhead: () => Promise.resolve(),
  placeCopies: () => {},
  offerBytes: () => () => Promise.resolve(),
  remember: () => {},
  packedProblem: () => undefined,
  openLanes: () => Promise.reject(new Error("no program can start here")),
} satisfies Partial<Machine>

export interface TestMachine extends Machine {
  /** Other programs, and root. */
  readonly beside: Beside
}
/** `stop` says at the end whether all files were saved. */
export function machineOf(
  stop: Machine["stop"] = async () => true,
  lastCalls = NO_END,
): TestMachine {
  const { page: kernel, files, core, beside } = emptyPage(lastCalls)
  beside.make(FOLDERS)
  return {
    kernel,
    files,
    core,
    beside,
    image: new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) }),
    bring: () => Promise.resolve(-StoreErrno.IO),
    ...WITHOUT_WORKERS,
    stop,
  }
}
