/** Whose functions a stack trace shows. */
import { expect, test } from "bun:test"
import { callersIn } from "../../../kernel/worker/fork-stack.ts"

const START = 2177
/** From WebKit 26.6, shortened: a `bash` that asks for a fork, started while another one was about to wait. */
const TWO_PROGRAMS = `traceNow@http://127.0.0.1:45499/worker.js:11410:26
forkReserve@http://127.0.0.1:45499/worker.js:14992:28
2@wasm-function[2]
778@wasm-function[778]
78@wasm-function[78]
2177@wasm-function[2177]
0@wasm-function[0]
runOne@http://127.0.0.1:45499/worker.js:18315:29
begin@http://127.0.0.1:45499/worker.js:18215:15
pause@http://127.0.0.1:45499/worker.js:18087:23
2@wasm-function[2]
1092@wasm-function[1092]
783@wasm-function[783]
waffle.copy@wasm-function[22]
2177@wasm-function[2177]
0@wasm-function[0]
runOne@http://127.0.0.1:45499/worker.js:18315:29`

test("the functions of a program that was about to wait are not those of the one that started on top of it", () => {
  expect(callersIn(TWO_PROGRAMS, [START])).toEqual(new Set([2, 778, 78, START]))
})
test("a trace that doesn't reach the start of the program shows too little", () => {
  expect(callersIn(TWO_PROGRAMS, [START + 1])).toBeUndefined()
  expect(callersIn("start@wasm-function[start]", [START])).toBeUndefined()
})
