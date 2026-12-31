/** What the page, its Workers and the runner of this test have in common. */

/** `core/mapping-fixture.ts` has these for Bun. A page can't load that file. */
export const PAGE = 65536
export const READ = 1
export const Operation = { Map: 1 } as const
/** Every byte of the file that is read after a restart. */
export const MARK = 173
/** Who starts the disk Worker. */
export const Home = {
  /** The page itself, see `kernel/page/own/receive-disk.ts`. */
  Own: "own",
  /** A tab that gets in line for its volume, see `kernel/tabs/disk-worker.ts`. */
  Tab: "tab",
} as const
export type Home = (typeof Home)[keyof typeof Home]
/** The second one's script, at the root of the site. */
export const TAB_DISK = "tab-disk-worker.js"
export interface Times {
  /** Nothing had changed. */
  readonly idleMs: readonly number[]
  /** After a new file. */
  readonly savedMs: readonly number[]
  /** The first bytes of a file after a restart, and all of them. */
  readonly firstMs: readonly number[]
  readonly allMs: readonly number[]
}
/** The global of the page. */
export const READY = "api"
export interface TestApi {
  check(home: Home): Promise<string>
  measure(home: Home, rounds: number): Promise<Times>
}
