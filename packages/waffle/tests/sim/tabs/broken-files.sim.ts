/** Which question for a file has broken the site's files in Chromium, and whether anybody could have known better. */
import { expect, test } from "bun:test"
import type { Directory, SiteStorage } from "../../../store/disk/disk-file.ts"
import { OpfsClient, Origin } from "../engine.ts"
import { storageOf } from "./browser/files.ts"

const FILE = "volume"
interface Openable {
  createSyncAccessHandle(): Promise<unknown>
}
/** What the client does with a folder that it has. Each asks the browser once. */
const QUESTIONS = {
  "for a file to make": (folder: Directory) => () => folder.getFileHandle(FILE, { create: true }),
  "for a file to open": async (folder: Directory) => {
    const entry = (await folder.getFileHandle(FILE, { create: true })) as Openable
    return () => entry.createSyncAccessHandle()
  },
} as const
type Prepare = (typeof QUESTIONS)[keyof typeof QUESTIONS]

/** For each question that has broken the files, whether it was asked in time. */
async function breaksOf(prepare: Prepare, before: number, meanwhile: number): Promise<boolean[]> {
  const origin = new Origin()
  const breaks: boolean[] = []
  const nothing = (): void => {}
  let answer = Promise.resolve()
  const storage = storageOf({
    origin,
    client: new OpfsClient("disk"),
    answer: () => answer,
    breaks: (isInTime) => void breaks.push(isInTime),
    refused: nothing,
    opened: nothing,
    closed: nothing,
    writes: nothing,
  }) as SiteStorage
  const ask = await prepare(await storage.getDirectory())
  const clear = (times: number): void => {
    for (let time = 0; time < times; time++) origin.clearSiteData()
  }
  clear(before)
  const { promise, resolve } = Promise.withResolvers<void>()
  answer = promise
  const asking = Promise.allSettled([ask()])
  clear(meanwhile)
  resolve()
  await asking
  // Once they are broken, no other question breaks them.
  await Promise.allSettled([ask()])
  expect(origin.opfs.originBroken).toBe(breaks.length > 0)
  return breaks
}

for (const [what, prepare] of Object.entries(QUESTIONS)) {
  test(`no clear: a question ${what} breaks nothing`, async () => {
    expect(await breaksOf(prepare, 0, 0)).toEqual([])
  })
  test(`a question ${what} was asked in time if the clear came before its answer`, async () => {
    expect(await breaksOf(prepare, 0, 1)).toEqual([true])
  })
  test(`a question ${what} after a clear came too late, also if another clear comes before its answer`, async () => {
    expect(await breaksOf(prepare, 1, 0)).toEqual([false])
    expect(await breaksOf(prepare, 1, 1)).toEqual([false])
  })
}
