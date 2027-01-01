/** What a disk Worker asks the browser for before anything else. Its script is the real one. */
import { afterEach, expect, test } from "bun:test"
import type { DiskSetup, FromDisk } from "../../../../kernel/page/disk-messages.ts"
import { areaOf } from "../../../../kernel/core/tables.ts"
import { TABLES_VERSION } from "../../../../kernel/tables-version.ts"
import { Noted } from "./noting-disk-worker.ts"
import { DISK_OWNER, G } from "../../../../kernel/tables/layout.ts"
import { diskStart } from "../../../../kernel/core/disk/parts.ts"
import { wordsOf } from "../../core.ts"
import { kernelLayout } from "../../../../kernel/tables/memory.ts"
import type { GoAhead } from "../../../../kernel/worker/start/seen.ts"
import { MEMORY_PAGES } from "../../../../kernel/tables/store.ts"
import { PagesInRust } from "../../../../kernel/core/disk/pages.ts"
import { FileInMemory } from "../../../../store/disk/memory-file.ts"
import { openInMemory } from "../../../../store/disk/volume.ts"
import { Core, modulesFor } from "../../core/builds.ts"
import { cacheOf } from "../../core/version.ts"
import { coreFile } from "../../core/files.ts"

let worker: Worker | undefined
afterEach(() => worker?.terminate())

/** It needs no more of its setup until the page has seen its lock. */
const SETUP: Partial<DiskSetup> = { version: TABLES_VERSION, name: "one", life: "page" }
type Said = Noted | FromDisk
/** Whoever doesn't wait for the page's answer has asked for the volume's lock by then. */
const QUIET_MS = 20

test("a disk Worker has the site's folder before it asks for its first two locks, and asks for no other one unless the page sees them", async () => {
  const said: Said[] = []
  const started = new Worker(new URL("noting-disk-worker.ts", import.meta.url))
  worker = started
  await new Promise<void>((resolve, reject) => {
    started.onerror = ({ message }) => reject(new Error(message))
    started.onmessage = ({ data }: MessageEvent<Said>) => {
      if (data === Noted.READY) return started.postMessage(SETUP)
      said.push(data)
      if (typeof data !== "object") return
      if ("otherLocks" in data) return resolve()
      setTimeout(() => started.postMessage({ goAhead: false } satisfies GoAhead), QUIET_MS)
    }
  })
  const here: FromDisk = { here: true, lockName: expect.any(String) as unknown as string }
  const asked = [Noted.FOLDER, Noted.ANSWER, Noted.LOCK, Noted.LOCK]
  expect(said).toEqual([...asked, here, { otherLocks: true }])
})

test("linking the disk leaves its area to its current owner and skips the bridge", async () => {
  const at = kernelLayout()
  const modules = await modulesFor(Core.RUST, coreFile, at)
  let reads = 0
  const area = areaOf(modules, at, DISK_OWNER)
  const previous = 0xa5
  area.fill(previous)
  const memory = wordsOf(modules)
  const { kernel, begin } = diskStart({
    memory,
    at,
    core: {
      ...modules,
      get bridge() {
        reads++
        return modules.bridge
      },
    },
  })
  expect(area.every((value) => value === previous)).toBe(true)
  const { make } = begin()
  expect(area.every((value) => value === 0)).toBe(true)
  const disk = openInMemory(memory, at, new FileInMemory(), MEMORY_PAGES, make)
  expect(cacheOf(disk)).toBeInstanceOf(PagesInRust)
  // Simulate a note left while the disk had the lock. Even a terminal closed since then must have its bit cleared.
  kernel.take()
  kernel.words[G.Notes] = 1
  kernel.mutex.drop()
  expect(kernel.words[G.Notes]).toBe(0)
  expect(kernel.mutex.holder).toBe(0)
  expect(reads).toBe(0)
})
