import { afterAll, expect, test } from "bun:test"
import type { ToPage } from "../../../../kernel/shared-memory/delivery/mail.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { OTHER } from "../../workers.ts"
import { Scene, SIZE } from "./fixture.ts"
import type { Start } from "./remote.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
type Report = ToPage | { failure: string } | { written: number } | { forgotten: boolean }

inRust("a real Worker writes through the posted buffer and forgets it before reuse", async () => {
  const scene = new Scene()
  const a = scene.begin()
  const worker = new Worker(new URL("./remote.ts", import.meta.url))
  try {
    const target = { number: OTHER, worker }
    const written = Promise.withResolvers<number>()
    const forgotten = Promise.withResolvers<boolean>()
    const failure = Promise.withResolvers<never>()
    worker.onmessage = ({ data }: MessageEvent<Report>) => {
      if ("failure" in data) return failure.reject(new Error(data.failure))
      if ("written" in data) return written.resolve(data.written)
      if ("forgotten" in data) return forgotten.resolve(data.forgotten)
      scene.page.receive(target, data)
    }
    worker.onerror = (event) => failure.reject(new Error(event.message))
    scene.recipients.set(OTHER, target)
    const {
      modules,
      around: { at },
    } = scene.core
    worker.postMessage({ modules, at, owner: OTHER, part: a.part } satisfies Start)
    expect(await Promise.race([written.promise, failure.promise])).toBe(SIZE)
    expect(new Uint8Array(scene.page.get(a.part)!)[0]).toBe(137)
    scene.rollback(a)
    scene.page.leaving(a.part)
    expect(await Promise.race([forgotten.promise, failure.promise])).toBe(true)
    await scene.freed(a.part)
    expect(scene.errors).toEqual([])
  } finally {
    worker.terminate()
    scene.page.leave()(true)
  }
})
