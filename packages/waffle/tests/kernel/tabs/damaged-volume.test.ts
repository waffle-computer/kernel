/** A tab's own disk Worker opens a volume in which something is damaged, and the tab's system starts on it. */
import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test"
import type { DiskSetup } from "../../../kernel/page/disk-messages.ts"
import { DiskNews, type FromDisk, type ToDisk } from "../../../kernel/tabs/news.ts"
import { TABLES_VERSION } from "../../../kernel/tables-version.ts"
import { writtenOver } from "../../store/leaves.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { sizeOf } from "../../store/one-value.ts"
import { Core } from "../core/builds.ts"
import { memoryFor } from "../page/api/memory.ts"
import { LATE, neededIn, TREES_APART } from "../page/disk/apart.ts"
import {
  AT,
  DONE,
  imageOf,
  install,
  PAGE,
  programsOf,
  programsWith,
  said,
} from "../page/disk/used-volume.ts"
import { chooseForFile } from "../scene.ts"
import { LINE, PAGE_LOCK, type PlayedVolume } from "./played-disk-worker.ts"

const core = await chooseForFile(afterAll)
// The real script of the disk Worker has no pauses to give to a build that asks for them.
const testInWorker = test.skipIf(core !== Core.RUST)

/** Only for a Worker that never answers. */
const HANG_MS = 120_000
setDefaultTimeout(HANG_MS)

const IMAGE = imageOf([])
let worker: Worker | undefined
afterEach(() => worker?.terminate())

/** What the disk Worker says to this, once it is one of these. */
function answer(
  disk: Worker,
  message: ToDisk | PlayedVolume,
  isIt: (data: FromDisk | string) => boolean,
): Promise<FromDisk> {
  const { promise, resolve, reject } = Promise.withResolvers<FromDisk>()
  disk.onmessage = ({ data }) => isIt(data) && resolve(data)
  disk.onerror = ({ message: error }) => reject(new Error(error))
  disk.postMessage(message)
  return promise
}
const isNews =
  (...wanted: readonly DiskNews[]) =>
  (data: FromDisk | string): boolean =>
    typeof data !== "string" && wanted.includes(data.news)

/** The tab leads, and its system starts. */
async function start(volume: PlayedVolume) {
  const disk = new Worker(new URL("played-disk-worker.ts", import.meta.url))
  worker = disk
  await answer(disk, volume, (data) => data === PAGE_LOCK)
  const { news } = await answer(disk, { lineUp: LINE }, isNews(DiskNews.MINE, DiskNews.FAILED))
  expect(news).toBe(DiskNews.MINE)
  const tables = memoryFor(AT)
  const { memory } = tables
  const mount: DiskSetup = {
    version: TABLES_VERSION,
    memory,
    at: AT,
    name: LINE.volume,
    life: "system",
    pageLock: PAGE_LOCK,
    memoryPages: AT.pages,
    programs: programsOf(IMAGE),
    core: tables.core,
  }
  const mounted = await answer(disk, { mount }, isNews(DiskNews.MOUNTED, DiskNews.FAILED))
  const started = mounted.news === DiskNews.MOUNTED ? await said(install(tables, IMAGE)) : undefined
  return { mounted: mounted.news, started, programs: programsWith(memory) }
}
const STARTED = { mounted: DiskNews.MOUNTED, started: DONE }

testInWorker.each(TREES_APART)(
  "a tab goes by the tree that has the folders of its start: %s",
  async (_, make) => {
    const apart = make()
    const needed = await neededIn(apart, IMAGE)
    const { data: bytes } = writtenOver(new MemoryFile(apart.file), needed)
    const { mounted, started } = await start({ bytes })
    expect({ mounted, started }).toEqual(STARTED)
  },
)
testInWorker.each(TREES_APART)(
  "a tab looks again when the device doesn't give what its start needs: %s",
  async (_, make) => {
    const apart = make()
    const bad = { block: await neededIn(apart, IMAGE), reads: 2 }
    const { mounted, started, programs } = await start({ bytes: apart.file.data, bad })
    expect({ mounted, started }).toEqual(STARTED)
    // The newest tree has it. Its contents are on the Worker's thread, and nobody brings them here.
    expect(sizeOf(programs, LATE)).toBe(PAGE)
  },
)
