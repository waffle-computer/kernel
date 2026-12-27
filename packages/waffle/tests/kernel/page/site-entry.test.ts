/** The page has the browser note the site before it loads anything. That must never be a reason why a start fails. */
import { expect, test } from "bun:test"
import { makeSiteEntry } from "../../../kernel/page/site-entry.ts"

const refused = new DOMException("this page may store nothing", "SecurityError")

test("the browser is asked once, for something that isn't there", async () => {
  const asked: string[] = []
  await makeSiteEntry(() => ({ has: async (name) => asked.push(name) > 1 }))
  expect(asked).toHaveLength(1)
})
test.each([
  ["has no such storage", () => undefined],
  ["refuses the question", () => ({ has: () => Promise.reject(refused) })],
  [
    "refuses the storage itself",
    () => {
      throw refused
    },
  ],
])("a browser that %s doesn't matter", async (_, storage) => {
  expect(await makeSiteEntry(storage)).toBeUndefined()
})
