/** A page has one runtime at a time, and everybody can see whether it has one. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { getEventListeners } from "node:events"
import {
  type RuntimeAvailability,
  RuntimeAvailabilityState as State,
} from "../../../../../core/control/page-owner.ts"
import { createRuntime, runtimeAvailability } from "../../../../../kernel/page/api/start.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { type Made, makeRuntime } from "../fake-worker.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const made: Made[] = []
function make(options?: RuntimeOptions): Made {
  const all = makeRuntime({}, options)
  made.push(all)
  return all
}
afterEach(async () => {
  for (const { runtime } of made.splice(0)) await runtime.dispose().catch(() => {})
})
type Held = Extract<RuntimeAvailability, { readonly state: typeof State.Held }>
function held(): Held {
  const owner = runtimeAvailability()
  if (owner.state !== State.Held) throw new Error(`the page is ${owner.state}`)
  return owner
}
const LIVE = /live page runtime/

test("a second runtime is refused until the first one has ended, and then the page is free at once", async () => {
  expect(runtimeAvailability()).toEqual({ state: State.Free })
  const { runtime } = make()
  const owner = held()
  expect(Object.isFrozen(owner)).toBe(true)
  expect(Object.keys(owner).toSorted()).toEqual(["changed", "released", "state"])
  expect(() => make()).toThrow(LIVE)
  runtime.onDispose(() => expect(() => make()).toThrow(LIVE))
  const waited = Promise.all([owner.released(), owner.changed(new AbortController().signal)])
  await runtime.dispose()
  await waited
  expect(runtimeAvailability().state).toBe(State.Free)
  make()
  // The first owner is gone for good, whoever has the page now.
  await owner.released()
  expect(held()).not.toBe(owner)
})
test("the page is free again though a hook of the last runtime failed", async () => {
  const { runtime } = make()
  runtime.onDispose(() => Promise.reject(new Error("mine")))
  await expect(runtime.dispose()).rejects.toThrow("mine")
  expect(runtimeAvailability().state).toBe(State.Free)
})
test("whoever stops waiting for the page leaves nothing behind", async () => {
  const { runtime } = make()
  const owner = held()
  const kept = new AbortController()
  const given = new AbortController()
  const waited = owner.released(kept.signal)
  const reason = new Error("no longer wanted")
  const refused = owner.changed(given.signal).catch((error: unknown) => error)
  given.abort(reason)
  expect(await refused).toBe(reason)
  expect(await owner.released(given.signal).catch((error: unknown) => error)).toBe(reason)
  expect(getEventListeners(given.signal, "abort")).toHaveLength(0)
  expect(getEventListeners(kept.signal, "abort")).toHaveLength(1)
  await runtime.dispose()
  await waited
  expect(getEventListeners(kept.signal, "abort")).toHaveLength(0)
})
test("the page has its owner while options are read, and is free after one of them was wrong", () => {
  const options = {
    get filesystem(): never {
      expect(runtimeAvailability().state).toBe(State.Held)
      throw new Error("a getter of the page")
    },
  }
  expect(() => createRuntime(options)).toThrow("a getter of the page")
  expect(runtimeAvailability().state).toBe(State.Free)
})
