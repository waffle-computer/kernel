/** Program failures, lost downloads and pending files from previous installations. */
import { NotRunnable } from "../../../../../kernel/page/api/catalog/loads.ts"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { build } from "../../../worker/module.ts"
import type { PageCase, Place } from "../case.ts"
import { HELD_ADAPTER } from "../adapters/asked.ts"
import { until } from "../life/tools.ts"
import { builtProgram, digestOf, REFUSED, runIn, saved, UNREAD, withOptions } from "./cases.ts"
import { tool } from "./streaming-cases.ts"

const NAME = "streamed"
const PATH = "/opt/streamed"
const PRINTED = PATH + " a\n"
const MOVED = "/opt/moved"
const OTHER = "/opt/another"

export const streamFailureCases: readonly PageCase[] = [
  {
    name: "a streamed file can come from a package installed while the read waits",
    right: [true, 2, 1],
    async got({ runtime }) {
      const { bytes, output, pkg, prepared } = await tool()
      const asked = Promise.withResolvers<void>()
      let first = 0
      let second = 0
      await runtime.programs.preload(
        pkg(() => {
          if (++first === 1) return new Response(bytes)
          asked.resolve()
          return new Response(new ReadableStream())
        }),
      )
      await runtime.filesystem.move(PATH, MOVED)
      const reading = runtime.filesystem.readFile(MOVED)
      await asked.promise
      const source = () => {
        second++
        return new Response(bytes)
      }
      await runtime.programs.onDemand({
        name: "another",
        programs: [{ path: OTHER, source, prepared }],
      })
      await runtime.programs.get(NAME)!.remove()
      const found = await reading
      return [found && (await digestOf(found.slice())) === output.sha256, first, second]
    },
  },
  {
    name: "a streamed file keeps the first HTTP failure when the second package is removed",
    right: "Program fetch failed:  (404)",
    async got({ runtime }) {
      const { bytes, pkg, prepared } = await tool()
      const asked = Promise.withResolvers<void>()
      await runtime.programs.onDemand(pkg(() => new Response(null, { status: 404 })))
      let first = true
      const source = () => {
        if (first) {
          first = false
          return new Response(bytes)
        }
        asked.resolve()
        return new Response(new ReadableStream())
      }
      await runtime.programs.preload({
        name: "another",
        programs: [{ path: OTHER, source, prepared }],
      })
      await runtime.filesystem.move(OTHER, MOVED)
      const reading = runtime.filesystem.readFile(MOVED).catch((error: Error) => error.message)
      await asked.promise
      await runtime.programs.get("another")!.remove()
      return reading
    },
  },
  {
    name: "a streamed program with the wrong packed memory is refused on both starts after one download",
    right: [REFUSED, REFUSED, 1, true],
    async got(place) {
      const { bytes: packed, pkg } = await tool()
      const memory = new TextEncoder().encode("memory")
      const at = packed.findIndex((_, i) => memory.every((byte, j) => byte === packed[i + j]))
      const bytes = packed.with(at, "M".charCodeAt(0))
      const output = { sha256: await digestOf(bytes), bytes: bytes.length }
      let loads = 0
      await place.runtime.programs.onDemand(
        pkg(() => {
          loads++
          return new Response(bytes)
        }, output),
      )
      const first = await runIn(place, PATH)
      const second = await runIn(place, PATH)
      const state = place.runtime.programs.get(NAME)!.state
      return [
        first,
        second,
        loads,
        "error" in state &&
          state.error instanceof NotRunnable &&
          state.error.message.includes("another memory"),
      ]
    },
  },
  ...[false, true].map((removing): PageCase => ({
    name:
      "a streamed file falls back to a second package when the first " +
      (removing ? "is removed" : "returns 404"),
    right: [true, 1, 2],
    async got({ runtime }) {
      const { bytes, output, pkg, prepared } = await tool()
      const asked = Promise.withResolvers<void>()
      let first = 0
      let second = 0
      const failing = pkg(() => {
        first++
        asked.resolve()
        if (removing) return new Response(new ReadableStream())
        return new Response(null, { status: 404 })
      })
      const installed = await installPrograms(runtime, [failing])
      const source = () => {
        second++
        return new Response(bytes)
      }
      await runtime.programs.preload({
        name: "another",
        programs: [{ path: OTHER, source, prepared }],
      })
      const reading = runtime.filesystem.readFile(OTHER)
      await asked.promise
      if (removing) await installed.dispose()
      const found = await reading
      return [found && (await digestOf(found.slice())) === output.sha256, first, second]
    },
  })),
  {
    name: "a streamed start retries after WebKit runs out of executable memory or the engine refuses it",
    right: [UNREAD, REFUSED, PRINTED, 3],
    async got(place) {
      const { bytes, pkg } = await tool()
      const worker = new URL("/worker.js", location.href)
      const script = `import ${JSON.stringify(worker.href)}
        const compile = WebAssembly.compileStreaming
        const failures = ["Out of executable memory at stub generation", "Compilation interrupted"]
        WebAssembly.compileStreaming = async response => {
          await compile(response)
          const message = failures.shift()
          if (!failures.length) WebAssembly.compileStreaming = compile
          throw new WebAssembly.CompileError(message)
        }`
      const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
      const program = () => new Worker(url, { type: "module" })
      try {
        return await withOptions(place, { workers: { program } }, async (own) => {
          let calls = 0
          await installPrograms(own.runtime, [
            pkg(() => {
              calls++
              return new Response(bytes)
            }),
          ])
          const first = await runIn(own, PATH)
          const second = await runIn(own, PATH)
          return [first, second, await runIn(own, PATH), calls]
        })
      } finally {
        URL.revokeObjectURL(url)
      }
    },
  },
  {
    name: "a streamed URL keeps HTTP and limit errors free of diagnostics",
    right: [true, true, true, true],
    async got({ runtime }) {
      const { url, receipt } = await builtProgram("prepared")
      const missing = new URL("/missing-program.wasm", location.href)
      const seen = []
      for (const wasm of [missing, url]) {
        const maxDownloadBytes = wasm === url ? 1 : receipt.output.bytes
        const program = { path: PATH, wasm, prepared: receipt, maxDownloadBytes }
        const failure = await runtime.programs
          .preload({ name: NAME, programs: [program] })
          .catch((error: Error) => error)
        const expected =
          wasm === url
            ? `Program download exceeds 1 bytes: ${url}`
            : `Program fetch failed: ${missing} (404)`
        seen.push(
          failure?.constructor === (wasm === url ? RangeError : Error),
          failure?.message === expected,
        )
        await runtime.programs.get(NAME)!.remove()
      }
      return seen
    },
  },
  {
    name: "uninstall cancels a streamed URL while its server still waits",
    right: true,
    async got({ runtime: { programs } }) {
      const { receipt } = await builtProgram("prepared")
      const held = HELD_ADAPTER + crypto.randomUUID()
      const wasm = new URL(held + ".wasm", location.href)
      try {
        await programs.onDemand({ name: NAME, programs: [{ path: PATH, prepared: receipt, wasm }] })
        const loading = programs.preload(NAME).catch((error: Error) => error.name)
        if (!(await until(async () => (await (await fetch(held + ".txt")).text()) === "1")))
          return false
        await programs.get(NAME)!.remove()
        if ((await loading) !== "AbortError") return false
        return await until(async () => (await (await fetch(held + ".aborted")).text()) === "true")
      } finally {
        await fetch(held + ".go")
      }
    },
  },
  {
    name: "a streamed response that an inconsistent receipt leaves unused is cancelled",
    right: true,
    async got({ runtime }) {
      const { prepared } = await tool()
      let cancelled = false
      const source = () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true
            },
          }),
        )
      const program = { path: PATH, source, prepared: { ...prepared, copies: [location.href] } }
      const error = await runtime.programs
        .preload({ name: NAME, programs: [program] })
        .catch((cause: unknown) => cause)
      return error instanceof NotRunnable && cancelled
    },
  },
  {
    name: "a streamed program with a retired import is refused until an explicit preload retries",
    right: [REFUSED, REFUSED, true, 1, true, 2],
    async got(place) {
      const { pkg } = await tool()
      const bytes = build({
        imports: [{ module: "runtime_proc", name: "exec_access", params: [], results: [] }],
        functions: [{ export: "_start", code: [] }],
        pages: 1,
      })
      const output = { sha256: await digestOf(bytes), bytes: bytes.length }
      let loads = 0
      const program = pkg(() => {
        loads++
        return new Response(bytes)
      }, output)
      const { programs } = place.runtime
      await programs.onDemand(program)
      const first = await runIn(place, PATH)
      const second = await runIn(place, PATH)
      const state = programs.get(NAME)!.state
      const refused = "error" in state && state.error instanceof NotRunnable
      const before = loads
      const retry = await programs
        .preload(NAME)
        .catch((error: unknown) => error instanceof NotRunnable)
      return [first, second, refused, before, retry, loads]
    },
  },
  {
    name: "a streamed module is reused by another package and after reinstall without calling its source",
    right: [PRINTED, OTHER + " a\n", PRINTED, 1],
    async got(place) {
      const { pkg, bytes, prepared } = await tool()
      let loads = 0
      const source = () => {
        loads++
        return new Response(bytes)
      }
      const first = await installPrograms(place.runtime, [pkg(source)])
      const a = await runIn(place, PATH)
      await installPrograms(place.runtime, [
        { name: "another", programs: [{ source, prepared, path: OTHER }] },
      ])
      const b = await runIn(place, OTHER)
      await first.dispose()
      await installPrograms(place.runtime, [pkg(source)])
      return [a, b, await runIn(place, PATH), loads]
    },
  },
  {
    name: "a streamed file cancels its last read and shares a retry across two readers",
    right: [true, true, true, true, 3],
    async got(place) {
      const { bytes, pkg, output } = await tool()
      let calls = 0
      const began = Promise.withResolvers<void>()
      const stopped = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const source = (signal: AbortSignal) => {
        calls++
        if (calls === 1) return new Response(bytes)
        if (calls === 2) {
          signal.addEventListener("abort", () => stopped.resolve(), { once: true })
          return new Response(
            new ReadableStream({
              pull() {
                began.resolve()
              },
            }),
          )
        }
        return new Response(
          new ReadableStream({
            async pull(controller) {
              held.resolve()
              await release.promise
              controller.enqueue(bytes)
              controller.close()
            },
          }),
        )
      }
      await installPrograms(place.runtime, [pkg(source)])
      await runIn(place, PATH)
      const { filesystem } = place.runtime
      const stop = new AbortController()
      const first = filesystem
        .readFile(PATH, { signal: stop.signal })
        .catch((error: unknown) => error === stop.signal.reason)
      await began.promise
      stop.abort()
      await stopped.promise
      const read = async () =>
        (await digestOf((await filesystem.readFile(PATH))!.slice())) === output.sha256
      const next = read()
      const other = read()
      await held.promise
      release.resolve()
      return [await first, stop.signal.aborted, await next, await other, calls]
    },
  },
  {
    name: "a moved streamed file needs the matching package on another visit, even with a receipt",
    right: [PRINTED, UNREAD, UNREAD, MOVED + " a\n"],
    async got(place) {
      const { bytes, pkg, prepared } = await tool()
      const options = saved("moved-stream")
      const install = (own: Place) => installPrograms(own.runtime, [pkg(() => new Response(bytes))])
      const first = await withOptions(place, options, async (own) => {
        await install(own)
        const ran = await runIn(own, PATH)
        await own.runtime.filesystem.move(PATH, MOVED)
        return ran
      })
      const absent = await withOptions(place, { ...options, preparedReceipts: [prepared] }, (own) =>
        runIn(own, MOVED),
      )
      const another = await withOptions(place, options, async (own) => {
        const other = await builtProgram("prepared")
        await installPrograms(own.runtime, [
          pkg(() => new Response(other.bytes), other.receipt.output),
        ])
        return runIn(own, MOVED)
      })
      const same = await withOptions(place, options, async (own) => {
        await install(own)
        return runIn(own, MOVED)
      })
      return [first, absent, another, same]
    },
  },
]
