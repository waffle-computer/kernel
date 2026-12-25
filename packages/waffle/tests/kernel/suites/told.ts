/** What the owner of a page hears when one of the runtime's files doesn't come as it should. */
import type { TestPage } from "../runner/page.ts"

export interface Told {
  readonly name: string
  readonly url?: string
  readonly status?: number
  readonly reason?: string
}
/** Before the kernel starts in a fresh page. */
export const listenIn = (tab: TestPage): Promise<void> => tab.evaluate(listen, undefined)
export const toldIn = (tab: TestPage): Promise<readonly Told[]> =>
  tab.evaluate(() => (globalThis as unknown as { told: Told[] }).told, undefined)

/** Runs in the page, before the kernel looks for `console.error`. */
function listen(): void {
  const told: Told[] = []
  const { error } = console
  Object.assign(globalThis, { told })
  console.error = (...what: unknown[]) => {
    error(...what)
    const { name, url, status, reason } = what[0] as Told
    told.push({ name, url, status, reason })
  }
}
