import type { BrowserContext, Page } from "playwright"
import { navigateTestPage } from "../testing/browser-navigation.js"

/** Tabs open at once. Each spends most of its time waiting for its program to fall asleep. */
const TABS = 6

/** Runs `checks` in tabs of their own, a few at a time, and returns every fault they find. */
export async function inTabs(
  context: BrowserContext,
  url: string,
  checks: readonly ((tab: Page) => Promise<string[]>)[],
): Promise<string[]> {
  const faults: string[] = []
  const left = checks.values()
  async function runTab() {
    for (const check of left) {
      const tab = await context.newPage()
      await navigateTestPage(tab, url)
      faults.push(...(await check(tab)))
      await tab.close()
    }
  }
  await Promise.all(Array.from({ length: TABS }, runTab))
  return faults
}
