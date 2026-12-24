/** What the cases do with a tab that has `page.ts` in it. */
import type { Engine } from "../../kernel/runner/names.ts"
import type { Tabs } from "../../kernel/runner/tabs.ts"
import type { StoreOps } from "./page.ts"

export const FILE = "/tmp/kept"
/** So long the lock of a Worker that was ended may stay, and how often a case looks. */
const FREE_MS = 10_000
const LOOK_MS = 20

export interface PageCase {
  readonly name: string
  readonly known?: string
  /** Where it fails. In all engines when nothing is said. */
  readonly knownIn?: Engine
  /** All of them when nothing is said. */
  readonly engines?: readonly Engine[]
  work(t: Tabs, volume: string): Promise<void>
}

type Call = <Op extends keyof StoreOps>(
  op: Op,
  ...args: Parameters<StoreOps[Op]>
) => ReturnType<StoreOps[Op]>
/** A tab with `page.ts` in it. */
export interface StorePage {
  readonly call: Call
  /** Leaves the page without a word and loads it anew. */
  reload(): Promise<void>
  close(): Promise<void>
}
export async function openPage(t: Tabs): Promise<StorePage> {
  const { page } = await t.bare()
  const load = (): Promise<unknown> =>
    page.evaluate("import('/store-page.js').then(() => undefined)")
  await load()
  const work = ([op, args]: [string, unknown[]]): unknown =>
    (globalThis as unknown as { storePage(op: string, ...args: unknown[]): unknown }).storePage(
      op,
      ...args,
    )
  const call = (op: string, ...args: unknown[]) =>
    t.inTime(op, page.evaluate<unknown, [string, unknown[]]>(work, [op, args]))
  const reload = async (): Promise<void> => {
    await page.reload()
    await load()
  }
  return { call: call as Call, reload, close: () => page.close() }
}
/** A volume with one file in it, and nobody who has it open. */
export async function withVolume(t: Tabs, volume: string): Promise<StorePage> {
  const page = await openPage(t)
  const failed = await page.call("start", volume)
  if (failed) throw new Error(`a healthy start failed: ${failed.message}`)
  await page.call("write", FILE, "kept")
  await stopped(page)
  return page
}
export async function stopped({ call }: StorePage): Promise<void> {
  const failed = await call("stop")
  if (failed) throw new Error(`the end of a runtime failed: ${failed.message}`)
}
export const isKept = async ({ call }: StorePage): Promise<boolean> =>
  (await call("read", FILE)) === "kept"

/** The browser frees the lock of a Worker that was ended a little later. */
export async function expectFree(t: Tabs, { call }: StorePage): Promise<void> {
  const end = performance.now() + FREE_MS
  let locks = await call("locks")
  while (locks.length > 0 && performance.now() < end) {
    await Bun.sleep(LOOK_MS)
    locks = await call("locks")
  }
  t.check("nobody has or wants the volume's lock", locks.length === 0, locks)
}
