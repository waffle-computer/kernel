import { expect, test } from "bun:test"
import { isThere } from "../../store/database.ts"

const NAME = "wanted"
type Answer = readonly string[] | undefined
/** Answers one question after the other, each `ms` after it was asked, or never where it has no answer. */
function browser(answers: readonly Answer[], ms = 0) {
  let asked = 0
  const databases = async (): Promise<IDBDatabaseInfo[]> => {
    const names = answers[asked++]
    if (!names) return new Promise(() => {})
    await Bun.sleep(ms)
    return names.map((name) => ({ name, version: 1 }))
  }
  return { databases, asked: () => asked }
}

test("the browser says which databases there are, and nobody makes one", async () => {
  expect(await isThere(NAME, undefined, browser([["other", NAME]]))).toBe(true)
  expect(await isThere(NAME, undefined, browser([["other"]]))).toBe(false)
})

test("it isn't asked in the moment in which it ends a connection", async () => {
  const played = browser([[NAME]])
  const asking = isThere(NAME, undefined, played)
  await Promise.resolve()
  expect(played.asked()).toBe(0)
  expect(await asking).toBe(true)
})

test("a question without an answer is asked again", async () => {
  const played = browser([undefined, undefined, [NAME]])
  expect(await isThere(NAME, undefined, played)).toBe(true)
  expect(played.asked()).toBe(3)
})

test("an answer that comes slowly counts although the question was asked again meanwhile", async () => {
  // Only the first one is ever answered, and later than the next one is asked.
  expect(await isThere(NAME, undefined, browser([[NAME]], 400))).toBe(true)
})

test("a browser that never answers is no sign that the database is gone", async () => {
  await expect(isThere(NAME, 300, browser([]))).rejects.toThrow("whether it has")
})
