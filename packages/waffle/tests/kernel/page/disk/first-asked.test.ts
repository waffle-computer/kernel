/** What a disk Worker asks the browser for before anything else. Its script is the real one. */
import { afterEach, expect, test } from "bun:test"
import type { DiskSetup, FromDisk } from "../../../../kernel/page/disk-messages.ts"
import { TABLES_VERSION } from "../../../../kernel/tables-version.ts"
import { Noted } from "./noting-disk-worker.ts"

let worker: Worker | undefined
afterEach(() => worker?.terminate())

/** It needs no more of its setup until it has found out that it isn't this page's. */
const SETUP: Partial<DiskSetup> = { version: TABLES_VERSION, name: "one", pageLock: "page" }
type Said = Noted | FromDisk

test("a disk Worker has the site's folder before it asks for its first lock", async () => {
  const said: Said[] = []
  const started = new Worker(new URL("noting-disk-worker.ts", import.meta.url))
  worker = started
  await new Promise<void>((resolve, reject) => {
    started.onerror = ({ message }) => reject(new Error(message))
    started.onmessage = ({ data }: MessageEvent<Said>) => {
      if (data === Noted.READY) return started.postMessage(SETUP)
      said.push(data)
      if (typeof data === "object") resolve()
    }
  })
  expect(said).toEqual([Noted.FOLDER, Noted.ANSWER, Noted.LOCK, { otherLocks: true }])
})
