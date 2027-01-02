/** One compiler failure at a time in a real program Worker. */
import type { PreparedReceipt } from "../../../../../core/wasi/prepared-receipt.ts"
import type { PageCase, Place } from "../case.ts"
import { builtProgram, runIn, UNREAD, withOptions } from "./cases.ts"

const NAME = "streamed"
const PATH = "/opt/streamed"
const ECHO = "/usr/bin/echo"
function neverAsked(): never {
  throw new Error("the system image has the program")
}

/** Only the first compilation of echo fails. Count the attempt before letting the test start it again. */
async function withFailedCompile(
  place: Place,
  kind: "RangeError" | "CompileError",
  work: (own: Place, receipt: PreparedReceipt, failures: () => number) => Promise<unknown>,
): Promise<unknown> {
  const { receipt } = await builtProgram("programs/echo")
  const worker = new URL("/worker.js", location.href)
  const script = `import ${JSON.stringify(worker.href)}
    const compile = WebAssembly.compile
    WebAssembly.compile = async source => {
      if (source.byteLength !== ${receipt.output.bytes}) return compile(source)
      WebAssembly.compile = compile
      postMessage("failed")
      throw new ${kind === "RangeError" ? 'RangeError("Out of memory")' : 'WebAssembly.CompileError("Out of executable memory at stub generation")'}
    }`
  const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
  let failures = 0
  const program = () => {
    const instance = new Worker(url, { type: "module" })
    instance.addEventListener("message", (event) => {
      if (event.data !== "failed") return
      event.stopImmediatePropagation()
      failures++
    })
    return instance
  }
  try {
    return await withOptions(place, { workers: { program } }, (own) =>
      work(own, receipt, () => failures),
    )
  } finally {
    URL.revokeObjectURL(url)
  }
}

export const imagePreloadCases: readonly PageCase[] = [
  ...(["RangeError", "CompileError"] as const).map((kind): PageCase => ({
    name: "a streamed alias and its image program start after a preload fails with " + kind,
    right: [1, "a\n", "a\n"],
    async got(place) {
      return withFailedCompile(place, kind, async (own, receipt, failures) => {
        await own.runtime.programs.preload({
          name: NAME,
          programs: [{ path: PATH, prepared: receipt, source: neverAsked }],
        })
        return [failures(), await runIn(own, PATH), await runIn(own, ECHO)]
      })
    },
  })),
  {
    name: "an image program retries a start after a non-streamed compiler runs out of executable memory",
    right: [UNREAD, "a\n"],
    async got(place) {
      return withFailedCompile(place, "CompileError", async (own) => [
        await runIn(own, ECHO),
        await runIn(own, ECHO),
      ])
    },
  },
]
