/** A tab whose disk fails in a flush, and ends before the tab has heard of it. */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { DiskNews } from "../../../kernel/tabs/news.ts"
import { FailingFile, Unflushed } from "../../store/failing-file.ts"
import { mounted } from "../../store/mounted.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../scene.ts"
import { PlayedBrowser, settle } from "./played-browser.ts"

await chooseForFile(afterAll)

let browser: PlayedBrowser
beforeEach(() => (browser = new PlayedBrowser()))
afterEach(() => browser.close())

test.each([
  { how: "failed in its flush", fails: true },
  { how: "worked", fails: false },
])(
  "a tab whose disk Worker ends says that something is lost only when the last save $how",
  async ({ fails }) => {
    const file = new FailingFile()
    const { store } = mounted(file, { inodes: 64, pages: 64 })
    const { w, at } = store
    browser.store = { w, at }
    const tab = await browser.lead()
    store.close(store.open("/last", OpenFlag.CREAT | OpenFlag.WRITE, 0o644))
    // The first flush is only for the volume itself.
    if (fails) file.failSoon(Unflushed.GONE, 1)
    expect(store.sync() < 0).toBe(fails)
    browser.disk.says(DiskNews.FAILED, { error: "no reason" })
    await settle()
    expect(tab.story.map((said) => said.includes("had not saved yet is lost"))).toEqual([fails])
  },
)
