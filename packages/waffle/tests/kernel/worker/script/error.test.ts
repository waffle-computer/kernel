/** What a page says when a Worker's file isn't there. */
import { afterEach, expect, test } from "bun:test"
import { ownScript } from "../../../../kernel/worker/script/own.ts"
import { reasonOf } from "../../../../kernel/worker/script/error.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../../helpers/test-worker.ts"

useGlobalWorkerRestore(afterEach)
const SILENT = { message: "" }

test("the file that a bundler has made is named, and no Worker begins for that", () => {
  let begun = 0
  class Counted extends EventTarget {
    constructor() {
      super()
      begun++
    }
  }
  swapGlobalWorker(Counted)
  const source = ownScript(() => new Worker(new URL("/assets/worker-1.js", "https://site.example")))
  expect(reasonOf(source, SILENT)).toStartWith(
    "cannot load https://site.example/assets/worker-1.js. The app's bundler has to make this file",
  )
  expect(begun).toBe(0)
  source()
  expect(begun).toBe(1)
})
test("an app's own function isn't called again", () => {
  let calls = 0
  const source = (): Worker => {
    calls++
    throw new Error("called")
  }
  expect(reasonOf(source, SILENT)).toBe("cannot load its script. The app has to serve it.")
  expect(calls).toBe(0)
})
test("an address is named, and what the browser says counts for more", () => {
  expect(reasonOf("/worker.js", SILENT)).toBe("cannot load /worker.js. The app has to serve it.")
  expect(reasonOf("/worker.js", { message: "it threw" })).toBe("it threw")
})
