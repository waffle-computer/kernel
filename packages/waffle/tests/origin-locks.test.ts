import { expect, test } from "bun:test"
import { FakeLocks } from "../../../tools/waffle-sim/origin/locks.ts"

const NAME = "lock"

/** Request `name` and hold it, once granted, until `release()`. */
function hold(locks: FakeLocks, options: { mode?: LockMode; signal?: AbortSignal }, name = NAME) {
  const held = Promise.withResolvers<void>()
  const granted = Promise.withResolvers<void>()
  const done = locks.request(name, options, () => {
    granted.resolve()
    return held.promise
  })
  return { granted: granted.promise, done, release: held.resolve }
}

async function modes(locks: FakeLocks) {
  const { held, pending } = await locks.query()
  return { held: held.map(({ mode }) => mode), pending: pending.map(({ mode }) => mode) }
}

test("shared requests queued behind an exclusive holder are granted together, as shared", async () => {
  const locks = new FakeLocks()
  const first = hold(locks, { mode: "exclusive" })
  const shared = [hold(locks, { mode: "shared" }), hold(locks, { mode: "shared" })]
  const last = hold(locks, { mode: "exclusive" })
  expect(await modes(locks)).toEqual({
    held: ["exclusive"],
    pending: ["shared", "shared", "exclusive"],
  })
  first.release()
  await Promise.all(shared.map(({ granted }) => granted))
  expect(await modes(locks)).toEqual({ held: ["shared", "shared"], pending: ["exclusive"] })
  for (const { release } of shared) release()
  await last.granted
  expect(await modes(locks)).toEqual({ held: ["exclusive"], pending: [] })
})

test("a shared request waits behind an exclusive one that waits for shared holders", async () => {
  const locks = new FakeLocks()
  const reader = hold(locks, { mode: "shared" })
  await reader.granted
  const withdraw = new AbortController()
  const writer = hold(locks, { mode: "exclusive", signal: withdraw.signal })
  const late = hold(locks, { mode: "shared" })
  expect(
    await locks.request(NAME, { mode: "shared", ifAvailable: true }, (lock) => lock),
  ).toBeNull()
  expect(await modes(locks)).toEqual({ held: ["shared"], pending: ["exclusive", "shared"] })
  const reason = new Error("no longer wanted")
  withdraw.abort(reason)
  await expect(writer.done).rejects.toBe(reason)
  await late.granted
  expect(await modes(locks)).toEqual({ held: ["shared", "shared"], pending: [] })
  expect(locks.abandoned).toEqual([NAME])
})

test("whenFree waits for shared holders too", async () => {
  const locks = new FakeLocks()
  const gate = Promise.withResolvers<void>()
  const holding = locks.request(
    "shared-lock",
    { mode: "shared", ifAvailable: true },
    () => gate.promise,
  )
  const free = locks.whenFree("shared-lock")
  expect(Bun.peek.status(free)).toBe("pending")
  gate.resolve()
  await holding
  await free
  expect(Bun.peek.status(locks.whenFree("shared-lock"))).toBe("fulfilled")
})
