import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { noInline } from "bun:jsc"
import { expect, test } from "bun:test"
import { isStackExhaustion } from "../proc/intrinsics/core.js"
import { isFailedAllocation, isSharedArrayBuffer } from "../proc/intrinsics/host.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { CallEnd, engineOverflow, inSmallSteps } from "./fixtures/stack-depths.js"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

declare module "bun:jsc" {
  /** Keep the engine from compiling `func` into its callers. Bun has it, but does not declare it. */
  function noInline(func: (...args: never[]) => unknown): void
}

const thrownBy = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error("nothing was thrown")
}

test("recognises each engine's stack error and nothing else", () => {
  expect(isStackExhaustion(engineOverflow())).toBe(true)
  // The wordings of JavaScriptCore, V8 and SpiderMonkey.
  expect(isStackExhaustion(new RangeError("Maximum call stack size exceeded."))).toBe(true)
  expect(isStackExhaustion(new RangeError("Maximum call stack size exceeded"))).toBe(true)
  const spiderMonkey = Object.assign(new Error("too much recursion"), { name: "InternalError" })
  expect(isStackExhaustion(spiderMonkey)).toBe(true)
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  const others = [
    new RangeError("Out of memory"),
    new Error("Maximum call stack size exceeded"),
    new WebAssembly.RuntimeError("unreachable"),
    "too much recursion",
    undefined,
    null,
    proxy,
  ]
  for (const other of others) expect(isStackExhaustion(other)).toBe(false)
})

test("a failed allocation's check lets out an overflow of the read inside it", () => {
  const overflow = engineOverflow()
  const error = new Proxy(new RangeError(), {
    getPrototypeOf() {
      throw overflow
    },
  })
  expect(thrownBy(() => isFailedAllocation(error))).toBe(overflow)
})

test(
  "the buffer checks let out an overflow of the native call inside them",
  () => {
    const run = fileURLToPath(new URL("./fixtures/forced-overflow-run.ts", import.meta.url))
    const output = execFileSync(process.execPath, [run], {
      encoding: "utf8",
      timeout: CHILD_LIMIT_MS,
    })
    expect(JSON.parse(output)).toEqual({ isSharedArrayBuffer: true })
  },
  SUBPROCESS_TEST_MS,
)

// Only the answers: the stack can also end before a check's own `try`, so this cannot tell whether
// the check lets an overflow out. The two tests above do.
const brandChecks: readonly (readonly [(value: unknown) => unknown, unknown])[] = [
  [isSharedArrayBuffer, new SharedArrayBuffer(4)],
  [isFailedAllocation, new RangeError()],
  [isStackExhaustion, new RangeError("Maximum call stack size exceeded.")],
]
for (const [check, value] of brandChecks)
  test(
    `${check.name} gives only right answers near the end of the stack`,
    () => {
      // Compiled into its caller, a check needs no stack of its own, and the stack cannot end in it.
      noInline(check)
      const ends = new Map<CallEnd, number>()
      let answer: unknown
      let wrong = 0
      inSmallSteps(
        () => {
          answer = undefined
          answer = check(value)
        },
        (end) => {
          ends.set(end, (ends.get(end) ?? 0) + 1)
          if (end === CallEnd.RETURNED && !answer) wrong++
        },
      )
      expect(wrong).toBe(0)
      expect(ends.get(CallEnd.RETURNED)).toBeGreaterThan(0)
      expect(ends.get(CallEnd.OVERFLOWED)).toBeGreaterThan(0)
    },
    TEST_CAP_MS,
  )
