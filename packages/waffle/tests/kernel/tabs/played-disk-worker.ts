/// <reference lib="webworker" />
/** The real script of a tab's disk Worker, in a browser with one volume that a test gives. */
import { FakeLocks } from "../../../../../tools/waffle-sim/origin/locks.ts"
import type { LineUp } from "../../../kernel/tabs/news.ts"
import { BadFile } from "../../store/bad-file.ts"
import { oldSign, PlayedDatabases } from "../../store/disk/played-databases.ts"
import { FakeStorage } from "../../store/fake-storage.ts"

export const LINE: LineUp = { volume: "one", file: "volume-1", madeAt: 0, life: "life" }
/** The page has this Web Lock. */
export const PAGE_LOCK = "page"
/** The first message. Only when that is answered, the script is there. */
export interface PlayedVolume {
  readonly bytes: Uint8Array
  /** The device doesn't give this block for so many reads. */
  readonly bad?: { readonly block: number; readonly reads: number }
}

async function play({ bytes, bad }: PlayedVolume): Promise<void> {
  const file = new BadFile()
  file.write(bytes, { at: 0 })
  file.flush()
  if (bad) Object.assign(file, { bad: bad.block, times: bad.reads })
  const storage = new FakeStorage()
  storage.files.set(`${LINE.file}.1`, file)
  const locks = new FakeLocks()
  void locks.request(PAGE_LOCK, {}, () => new Promise(() => {}))
  const indexedDB = new PlayedDatabases()
  indexedDB.sign = Object.assign(oldSign(LINE.file), { file: LINE.file })
  Object.assign(navigator, { storage, locks })
  Object.assign(globalThis, { indexedDB })
  await import("../../../kernel/tabs/disk-worker.ts")
  postMessage(PAGE_LOCK)
}
if (!Bun.isMainThread)
  addEventListener("message", ({ data }: MessageEvent<PlayedVolume>) => void play(data), {
    once: true,
  })
