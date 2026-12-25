/** What cases leave on the disk of their site. They run one after another in one page, and a browser gives a site only so much room. */
import { sleep } from "./case.ts"

/** A Worker that has just ended can hold its file for a moment longer. */
const LIMIT_MS = 5000
const LOOK_MS = 20

export interface SiteUse {
  /** The most that was used when a case was over, before its files were removed. */
  readonly most: number
  readonly now: number
  /** What the browser would let the site have. */
  readonly quota: number
}
let most = 0

const names = async (): Promise<string[]> =>
  Array.fromAsync((await navigator.storage.getDirectory()).keys())

/** Removes everything but `kept`, and answers what could not be removed. */
async function removeOthers(kept: readonly string[]): Promise<string | undefined> {
  most = Math.max(most, (await navigator.storage.estimate()).usage ?? 0)
  for (const end = performance.now() + LIMIT_MS; ; await sleep(LOOK_MS)) {
    const root = await navigator.storage.getDirectory()
    const others = (await names()).filter((name) => !kept.includes(name))
    const removals = others.map((name) => root.removeEntry(name, { recursive: true }))
    const failed = (await Promise.allSettled(removals)).filter(
      ({ status }) => status === "rejected",
    )
    if (failed.length === 0) return undefined
    if (performance.now() > end) return `still on the disk: ${others.join(" ")}`
  }
}
async function use(): Promise<SiteUse> {
  const { usage = 0, quota = 0 } = await navigator.storage.estimate()
  return { most: Math.max(most, usage), now: usage, quota }
}
export const siteDisk = { names, removeOthers, use }
export type SiteDisk = typeof siteDisk
Object.assign(globalThis, { siteDisk })
