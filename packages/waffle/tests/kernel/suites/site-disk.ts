/** Keeps the disk of a suite's site empty between its cases, and says how much of it they used. */
import type { SiteDisk } from "../page/api/site-disk.ts"
import type { TestPage } from "../runner/page.ts"
import type { TestRun } from "../runner/test-run.ts"

interface InPage {
  readonly siteDisk: SiteDisk
}
const BYTES_IN_MIB = 1024 * 1024
const mib = (bytes: number): string => `${Math.round(bytes / BYTES_IN_MIB)} MiB`
// These run in the page.
const emptyInPage = (): Promise<string | undefined> =>
  (globalThis as unknown as InPage).siteDisk.removeOthers([])
const useInPage = (): ReturnType<SiteDisk["use"]> =>
  (globalThis as unknown as InPage).siteDisk.use()

/** No runtime may have a volume open. Answers what is still there. */
export const emptyDisk = (tab: TestPage): Promise<string | undefined> =>
  tab.evaluate(emptyInPage, undefined)

export async function noteDiskUse(run: TestRun, tab: TestPage): Promise<void> {
  const use = await tab.evaluate(useInPage, undefined)
  run.note(
    `the site's files: ${mib(use.most)} at most after a case, ${mib(use.now)} at the end. The browser counts ${mib(use.counted)} of ${mib(use.quota)}`,
  )
}
