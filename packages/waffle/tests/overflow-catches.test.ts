import { expect, test } from "bun:test"
import {
  catchesKeepingOverflow,
  guestWorkerSources,
  parseSource,
  reportOverflowCatches,
} from "./overflow-catches/scan.ts"

// No `catch` in a guest Worker may keep a stack overflow, or the guest would run on after it.

/** Only a hang gets here: the test reads the whole guest Worker once for each lost line. */
const REMOVAL_TEST_CAP_MS = 180_000

const sources = await guestWorkerSources()

/** Every line of the guest Worker's code that asks for an overflow or lets one through. */
const rethrows = sources.flatMap((source) =>
  Array.from(
    source.text.matchAll(
      /^ *(?!import|export).*\b(?:rethrowStackExhaustion|leavesImport|isStackExhaustion)\((?!.*: ).*$/gm,
    ),
    (match) => ({ source, at: match.index, line: match[0] }),
  ),
)

/** Lines whose `catch` lets an overflow out without them, and what else they are for. */
const ALSO_LEAVES: readonly (readonly [string, string, string])[] = [
  ["browser/worker.ts", "rethrowStackExhaustion(error)", "keeps the error out of the report"],
  [
    "browser/worker/held-guest.ts",
    "if (isStackExhaustion(error)) return 0",
    "not ENOMEM: left to the start itself",
  ],
  ["core/descriptors.ts", "rethrowStackExhaustion(cause)", "skips the rollback"],
  [
    "proc/abi.ts",
    "if (leavesImport(error) || errorInstance(error, ExecutionUnwind)) throw error",
    "skips a signal",
  ],
  [
    "proc/abi.ts",
    "if (isStackExhaustion(error) || errorInstance(error, ExecutionUnwind)) ticket.cancel()",
    "withdraws the request",
  ],
  [
    "proc/abi/host-error.ts",
    "if (leavesImport(caught)) throw caught",
    "the notice is checked next",
  ],
  ["proc/abi/host-error.ts", "rethrowStackExhaustion(error)", "an exit notice's own overflow"],
  ["vfs/transport/lane-use.ts", "if (isStackExhaustion(error)) return true", "keeps the lane shut"],
]

const RETHROW =
  "function rethrowStackExhaustion(error) { if (isStackExhaustion(error)) throw error }"

const keeps = (body: string, helpers = "") =>
  catchesKeepingOverflow([
    parseSource(
      "fixture.ts",
      `class ProcessError extends Error {}\n${helpers}\nfunction call() { try { run() } catch (error) { ${body} } }`,
    ),
  ]).length > 0

test("every catch in the guest Worker lets a stack overflow out or has a waiver that fits", () => {
  expect(reportOverflowCatches(sources)).toEqual({ kept: [], stale: [] })
})

test(
  "the check notices every lost rethrow",
  () => {
    const unnoticed = rethrows.filter(({ source, at, line }) => {
      const text = source.text.slice(0, at) + source.text.slice(at + line.length)
      const cut = parseSource(source.fileName, text)
      const changed = sources.map((other) => (other === source ? cut : other))
      return reportOverflowCatches(changed).kept.length === 0
    })
    expect(unnoticed.map(({ source, line }) => [source.fileName, line.trim()])).toEqual(
      ALSO_LEAVES.map(([file, line]) => [file, line]),
    )
    expect(rethrows.length).toBeGreaterThan(ALSO_LEAVES.length)
  },
  REMOVAL_TEST_CAP_MS,
)

for (const body of [
  "return -EIO",
  "errors.push(error)",
  "if (error instanceof ProcessError) throw error; return -EIO",
  "if (isInstance(error, ProcessError)) return error.errno; return -EIO",
  "if (ready) throw error",
  "throw new Error('failed')",
  "unknown(error)",
  "const run = () => rethrowStackExhaustion(error); return -EIO",
  "if (isFailedAllocation(error)) return -ENOMEM; throw error",
  "if (isInstance(error, RangeErrorConstructor)) return -EMFILE; throw error",
  "if (error instanceof RangeError) return -EMFILE; throw error",
  "if (error instanceof Error) return -EIO; throw error",
  "if (error instanceof type) return -EIO; throw error",
  "if (error instanceof InternalError) return -1; throw error",
  "const Failure = RangeError; if (error instanceof Failure) return -1; throw error",
  "enabled && rethrowStackExhaustion(error); return -1",
  "enabled || rethrowStackExhaustion(error); return -1",
  "enabled ?? rethrowStackExhaustion(error); return -1",
  "host?.rethrowStackExhaustion(error); return -1",
  "for (const entry of entries) { return 1 } throw error",
  "while (ready()) { if (done) return 1 } throw error",
  "for (const entry of entries) throw error",
  "switch (kind) { case 1: return 2 } throw error",
  "out: { break out } throw error",
  "error = other; throw error",
  "{ const error = other; throw error }",
  "{ const { error } = other; throw error }",
  "[error] = [other]; throw error",
  "({ reason: error } = other); throw error",
  "for (error of errors) cleanup(); throw error",
])
  test(`notices: ${body}`, () => expect(keeps(body, RETHROW)).toBe(true))

for (const body of [
  "throw error",
  "cleanup(); throw error",
  "if (isStackExhaustion(error)) throw error; return -EIO",
  "if (!isInstance(error, ProcessError)) throw error; return error.errno",
  "if (error instanceof ProcessError) return error.errno; throw error",
  "const reason = exitReason(error); throw reason",
  "throw exit.leave(error)",
  "for (const entry of entries) entry.close(); throw error",
  "return passes(error)",
  "rethrowStackExhaustion(error) || cleanup(); return -EIO",
  "[last] = [error]; throw error",
])
  test(`accepts: ${body}`, () => {
    const passes =
      "function passes(reason) { if (isStackExhaustion(reason)) throw reason; return 1 }"
    expect(keeps(body, `${RETHROW}\n${passes}`)).toBe(false)
  })

test("a catch without a variable is noticed, and a renamed import is followed", () => {
  const file = (name: string, text: string) => parseSource(name, text)
  expect(catchesKeepingOverflow([file("a.ts", "try { run() } catch {}")])).toHaveLength(1)
  const renamed = [
    file("errno.ts", "export function errnoOf(error) { throw error }"),
    file("bridge.ts", 'export { errnoOf as fsErrno } from "./errno.js"'),
    file(
      "use.ts",
      'import { fsErrno as of } from "./bridge.js"\ntry { run() } catch (error) { of(error) }',
    ),
  ]
  expect(catchesKeepingOverflow(renamed)).toEqual([])
})
