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
        return (await loading) === "AbortError"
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
    name: "a streamed program with a retired import fails each exec with ENOEXEC after one load",
    right: [REFUSED, REFUSED, true, 1],
    async got(place) {
      const { pkg } = await tool()
      const bytes = build({
        imports: [{ module: "runtime_proc", name: "exec_access", params: [], results: [] }],
        functions: [{ export: "_start", code: [] }],
        pages: 1,
      })
      const output = { sha256: await digestOf(bytes), bytes: bytes.length }
      let loads = 0
      let failure: unknown
      const program = pkg(() => {
        loads++
        return new Response(bytes)
      }, output)
      await installPrograms(place.runtime, [program], {
        onLoad(_, state) {
          if ("error" in state) failure = state.error
        },
      })
      return [
        await runIn(place, PATH),
        await runIn(place, PATH),
        failure instanceof NotRunnable,
        loads,
      ]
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
