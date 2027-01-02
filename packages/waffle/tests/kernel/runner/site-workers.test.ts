/** The Workers of the pages that tests open. WebKit can end a whole page with one that lacks a line of those that ship. */
import { afterAll, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { scratchTemplate } from "../../../testing/browser-tmpdir.ts"
import { buildScripts, Site } from "./sites.ts"
import { READS_TYPE_ERROR } from "./worker-entries.ts"

/** Every page with a kernel of ours. */
const SITES = [
  Site.New,
  Site.Checked,
  Site.Late,
  Site.Faults,
  Site.Tabs,
  Site.Package,
  Site.Calls,
  Site.Preview,
  Site.Delivery,
] as const
/** Each of these pages has them, and they send messages to themselves. */
const ALWAYS = ["worker.js", "lane-worker.js"]
/** So do these, in the pages that have them. The Worker for JavaScript reads every global, see `kernel/lane/realm.ts`. */
const SOMETIMES = ["display-worker.js", "card-worker.js"]

const scratch = await mkdtemp(scratchTemplate("site-workers-"))
afterAll(() => rm(scratch, { recursive: true, force: true }))

test.each(SITES)("site %s: its Workers have the line that protects a page", async (site) => {
  const folder = join(scratch, site)
  await buildScripts(site, folder)
  const there = SOMETIMES.filter((name) => existsSync(join(folder, name)))
  for (const name of ALWAYS.concat(there))
    expect(await Bun.file(join(folder, name)).text(), name).toMatch(READS_TYPE_ERROR)
})
