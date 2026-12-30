/** Volumes that cannot be opened or are given up, see `cases.ts`. */
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { guestsApart, USUAL } from "../../kernel/runner/kernel-guests.ts"
import { guestOf } from "../../kernel/runner/guests.ts"
import { When } from "../../kernel/runner/names.ts"
import { newLibrary } from "../../kernel/runner/places.ts"
import { planned } from "../../kernel/runner/plan.ts"
import { Site } from "../../kernel/runner/sites.ts"
import {
  BROWSERS,
  MINUTE_MS,
  ONLY_NEW,
  shareOf,
  shares,
  type Suite,
} from "../../kernel/runner/suite.ts"
import { Tabs } from "../../kernel/runner/tabs.ts"
import type { TestRun } from "../../kernel/runner/test-run.ts"
import { CLEAR_CASES } from "./clear-cases.ts"
import { BUSY_CASES, WHILE_BUSY } from "./busy-cases.ts"
import { PAGE_CASES, SYNC_WRITE } from "./cases.ts"
import { EMPTYING_CASES, USES_TMP } from "./emptying-cases.ts"
import { SILENT_CASES } from "./silent-cases.ts"

const LIMIT_MS = 90_000
/** Beside the page for tabs, whose disk Worker is another one. */
const ENTRIES: Readonly<Record<string, string>> = {
  "store-page": import.meta.resolve("./page.ts"),
  "store-file-worker": import.meta.resolve("./file-worker.ts"),
  "store-denied-worker": import.meta.resolve("./denied-disk-worker.ts"),
  "store-disk-worker": import.meta.resolve("../../../kernel/page/disk-worker.ts"),
}
async function build(folder: string): Promise<void> {
  const site = planned.site(folder, Site.Tabs)
  const bundle = async ([name, source]: [string, string]): Promise<void> => {
    const { outputs } = await Bun.build({
      entrypoints: [fileURLToPath(source)],
      target: "browser",
      format: "esm",
    })
    await Bun.write(join(site, `${name}.js`), outputs[0]!)
  }
  await Promise.all(Object.entries(ENTRIES).map(bundle))
}
async function pages(run: TestRun): Promise<void> {
  const all = PAGE_CASES.concat(CLEAR_CASES, SILENT_CASES, BUSY_CASES, EMPTYING_CASES).map(
    (each, at) => ({
      ...each,
      volume: `store${at}`,
    }),
  )
  const here = all.filter(({ engines }) => engines?.includes(run.plan.engine) ?? true)
  const chosen = run.choose(shareOf(run, here))
  if (chosen.length === 0) return
  const tabs = await Tabs.open(run)
  for (const { name, work, volume, known } of chosen)
    await run.test(name, () => tabs.run(() => work(tabs, volume)), {
      limitMs: LIMIT_MS,
      known,
    })
}
const suite: Suite = {
  about:
    "Volumes that the browser refuses, that are damaged in use or cleared, and tabs that give theirs up",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: shares(4),
  limitMs: 8 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Tabs,
  // This page asks for its programs itself.
  guests: () =>
    guestsApart(...USUAL).concat(
      [SYNC_WRITE, WHILE_BUSY, USES_TMP].map((name) => ({
        ...guestOf(join(import.meta.dir, `${name}.c`)),
        sysroot: newLibrary()?.sysroot,
        // As a user brings it. The kernel prepares it itself, and refuses one that is prepared already.
        isUnprepared: true,
        isApart: true,
      })),
    ),
  build,
  run: pages,
}
export default suite
