import { expect, test } from "bun:test"
import { readCommand } from "./command.ts"

const partsOf = (suite: string, engine: string): string[] =>
  readCommand([suite, engine])
    .jobs.filter((job) => job.suite === "vite-app")
    .map(({ part }) => part)

test("a suite can have fewer parts on every change than when somebody names it", () => {
  expect(partsOf("vite-app", "webkit")).toEqual(["dev", "preview"])
  expect(partsOf("change", "webkit")).toEqual(["preview"])
  expect(partsOf("change", "chromium")).toEqual(["dev"])
  expect(partsOf("change", "firefox")).toEqual([])
})
test("a suite that says nothing of that runs whole", () => {
  const partsIn = (suites: string): string[] =>
    readCommand([suites, "chromium"])
      .jobs.filter(({ suite }) => suite === "package")
      .map(({ part }) => part)
  expect(partsIn("change")).toEqual(partsIn("package"))
})
