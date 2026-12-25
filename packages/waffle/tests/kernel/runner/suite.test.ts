import { expect, test } from "bun:test"
import { Engine, When } from "./names.ts"
import { partsFor } from "./suite.ts"

const parts = ["dev", "preview"]

test("on every change a suite may have fewer parts than when somebody names it", () => {
  const suite = { parts, onChange: { [Engine.WebKit]: ["preview"] } }
  expect(partsFor(suite, Engine.WebKit, undefined)).toEqual(parts)
  expect(partsFor(suite, Engine.WebKit, When.Change)).toEqual(["preview"])
  expect(partsFor(suite, Engine.Firefox, When.Change)).toEqual([])
})
test("a suite that says nothing of that has all of them", () => {
  expect(partsFor({ parts }, Engine.WebKit, When.Change)).toEqual(parts)
})
