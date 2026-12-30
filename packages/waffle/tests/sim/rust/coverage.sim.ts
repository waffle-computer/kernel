/** Until the comparison core goes, every thread suite, order list and rule must have a Rust witness. */
import { expect, test } from "bun:test"
import { lockSearches } from "../lock/searches.ts"
import { lockSuites } from "../lock/suites.ts"
import { EpollProperty } from "../parts/epoll/rules.ts"
import { partSearches } from "../parts/searches.ts"
import { partSuites } from "../parts/suites.ts"
import { TerminalProperty } from "../parts/terminal/properties.ts"
import { SUFFIX } from "./suffix.ts"
import { lockTurnsInRust, rustSearches, rustSuites } from "./suites.ts"

/** The fault moves with the operation. Rust reuses rows without first clearing them and keeps a file instead of a private handle. */
const equivalents: Readonly<Record<string, string>> = {
  "row-of-a-watch-emptied-without-a-note": "dropped-watch-without-a-note",
  "row-used-again-without-a-note": "given-up-and-counted-in-two-changes",
  "goes-on-after-its-mark": "told-to-stop-and-takes-the-lock",
  "gives-the-lock-back-and-tells-nobody": "freed-and-nobody-told",
  "told-to-stop-and-takes-the-lock-to-free-files": "told-to-stop-and-takes-the-lock",
  "told-to-stop-and-keeps-what-it-had-left": "told-to-stop-and-tidies-up-under-the-lock",
  "kept-handle-stays-open": "kept-file-stays-open",
  "kept-handle-closed-without-the-lock": "told-to-stop-and-tidies-up-under-the-lock",
  "group-in-front-changed-without-the-lock":
    "page-that-shuts-the-terminal-takes-the-group-from-the-front",
}
/** Rust takes the first keys before sleeping. The reader can return a short count instead of an error. */
const reports: Readonly<Record<string, string>> = {
  "read-ends-as-soon-as-its-input-is-gone": TerminalProperty.LINES,
  "read-ends-with-nothing-although-keys-are-left": TerminalProperty.LINES,
  "notes-of-the-page-forgotten-when-a-worker-ends": TerminalProperty.SCREEN,
  "news-without-a-call": EpollProperty.TELLS,
}

for (const suite of lockSuites.concat(partSuites)) {
  test(`the rules and planted faults of ${suite.name} have Rust cases`, () => {
    const peer = rustSuites.find(({ name }) => name === suite.name + SUFFIX)!
    expect(suite.always.filter((rule) => !peer.always.includes(rule))).toEqual([])
    expect(suite.sometimes.filter((rule) => !peer.sometimes.includes(rule))).toEqual([])
    for (const { name, caughtBy } of suite.mutants) {
      // Burial wakes every sleeper in the lifetime suite. The turns suite tests the same change to the waiter bit.
      const waiter = name === "others-who-sleep-forgotten"
      const target = waiter ? lockTurnsInRust : peer
      const fault = waiter ? "others-who-sleep-passed-over" : (equivalents[name] ?? name)
      const found = target.mutants.find((one) => one.name === fault)
      expect({ name, rule: found?.caughtBy }).toEqual({ name, rule: reports[name] ?? caughtBy })
    }
  })
}
test("each list of orders has the same subject on Rust", () => {
  for (const [name, search] of Object.entries({ ...lockSearches, ...partSearches }))
    expect(rustSearches[name + SUFFIX]?.suite).toBe(search.suite + SUFFIX)
})
