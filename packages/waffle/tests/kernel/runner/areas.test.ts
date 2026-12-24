import { expect, test } from "bun:test"
import { startsOneOf } from "./areas.ts"

const threaded = startsOneOf(["routing", "leader", "exec-by-thread"])

test.each([
  "routing main 1 11",
  "pwd; routing own",
  "echo a | routing own",
  "pwd && MODE=1 routing own",
  "for each in 1 2; do routing $each; done",
  "if routing own; then echo yes; fi",
  "while ! routing own; do sleep 1; done",
  "watch -s routing alone",
  "watch exec-by-thread fatal",
  "program=$(command -v routing)\n$program own",
  "$(command -v routing) own",
  "/tests/signals/leader alone",
])("a program with threads is started by `%s`", (script) => {
  expect(threaded.test(script)).toBe(true)
})

test.each([
  "lock-ends leader",
  "echo routing",
  "quiet leader; echo $?",
  "leader-of",
  "routing.sh",
  "cat </tests/signals/leader",
])("no program with threads is started by `%s`", (script) => {
  expect(threaded.test(script)).toBe(false)
})
