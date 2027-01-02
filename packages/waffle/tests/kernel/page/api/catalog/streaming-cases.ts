/** Compile the packer's actual output, including the private memory import that only the bytes describe. */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import { NotRunnable } from "../../../../../kernel/page/api/catalog/loads.ts"
import { newStat } from "../../../../../kernel/tables/files.ts"
import { hexOf } from "../../../../../kernel/late/source.ts"
import { pack } from "../../../../../kernel/worker/pack.ts"
import { type PageCase, type Place } from "../case.ts"
import { builtProgram, digestOf, runIn, saved, withOptions } from "./cases.ts"

// Outside the system image directories, where boot deletes former pending programs.
const PATH = "/opt/streamed"
const PRINTED = PATH + " a\n"
const NAME = "streamed"

export async function tool() {
  const { bytes: raw, receipt } = await builtProgram("prepared")
  const unexpected = (): never => {
    throw new Error("this program never forks")
  }
  const { bytes } = pack(raw, unexpected, { id: NAME, hash: unexpected })
  const output = { bytes: bytes.length, sha256: await digestOf(bytes) }
  const prepared = { ...receipt, output }
  const pkg = (source: (signal: AbortSignal) => Response, expected = output) => ({
    name: NAME,
    programs: [{ path: PATH, source, prepared: { ...prepared, output: expected } }],
  })
  return { bytes, output, pkg, prepared }
}

/** A known size hides the pending flag from stat. Inspect what the workspace would save. */
async function pending({ files }: Place): Promise<string | undefined> {
  const places = files.inRust.placesOf(files)
  const stat = newStat()
  const errno = await places.patient(() => places.stat(PATH, false, stat))
  if (errno !== 0) throw new Error(`stat failed: ${errno}`)
  return stat.aux === 0 ? undefined : hexOf(stat.source)
}

export const streamingCases: readonly PageCase[] = [
  {
    name: "a streamed program starts twice during preload and only a read brings its bytes",
    right: [PRINTED, PRINTED, 1, true, true, 2, true],
    async got(place) {
      const { bytes, output, pkg } = await tool()
      const gate = Promise.withResolvers<void>()
      const asked = Promise.withResolvers<void>()
      let loads = 0
      const source = () => {
        loads++
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(bytes.subarray(0, 5))
              asked.resolve()
              await gate.promise
              controller.enqueue(bytes.subarray(5))
              controller.close()
            },
          }),
        )
      }
      const { programs, filesystem } = place.runtime
      await programs.onDemand(pkg(source))
      const ahead = programs.preload(NAME)
      await asked.promise
      const first = runIn(place, PATH)
      const second = runIn(place, PATH)
      gate.resolve()
      await ahead
      const starts = await Promise.all([first, second])
      const before = loads
      const empty = (await pending(place)) === output.sha256
      const copy = "/tmp/copy-streamed"
      await place.sh(`cp ${PATH} ${copy}`)
      const read = await filesystem.readFile(copy)
      return [
        ...starts,
        before,
        empty,
        read && (await digestOf(read.slice())) === output.sha256,
        loads,
        (await pending(place)) === undefined,
      ]
    },
  },
  {
    name: "a streamed program must match the size and digest separately, even for valid code",
    right: [true, true, true, PRINTED],
    async got(place) {
      const { bytes, output, pkg } = await tool()
      const { programs } = place.runtime
      const wrong = [
        { ...output, sha256: "0".repeat(64) },
        { ...output, bytes: output.bytes - 1 },
        { ...output, bytes: output.bytes + 1 },
      ]
      const refused = []
      for (const expected of wrong) {
        await programs.onDemand(pkg(() => new Response(bytes), expected))
        const before = await pending(place)
        const failed = await programs
          .preload(NAME)
          .catch((error: unknown) => error instanceof NotRunnable)
        refused.push(failed && before === (await pending(place)))
        await programs.get(NAME)!.remove()
      }
      await programs.onDemand(pkg(() => new Response(bytes)))
      return [...refused, await runIn(place, PATH)]
    },
  },
  {
    name: "a streamed program rejects a wrong hash, excess bytes, a cut-off body and a failed body, then retries",
    right: [true, true, true, "lost connection", PRINTED, 5],
    async got(place) {
      const { bytes, pkg } = await tool()
      const changed = bytes.slice()
      changed[changed.length - 2]! ^= 1
      const broken = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("lost connection"))
        },
      })
      const attempts = [
        changed,
        new Uint8Array(bytes.length + 1),
        bytes.slice(0, -1),
        broken,
        bytes,
      ]
      let loads = 0
      const { programs } = place.runtime
      await programs.onDemand(pkg(() => new Response(attempts[loads++]!)))
      const refusals = []
      for (let step = 1; step < attempts.length; step++)
        refusals.push(
          await programs.preload(NAME).then(
            () => false,
            (error: unknown) => error instanceof NotRunnable || (error as Error).message,
          ),
        )
      return [...refusals, await runIn(place, PATH), loads]
    },
  },
  {
    name: "a streamed program reads its own verified file after a failed read",
    right: [PRINTED, true, true, true, 3],
    async got(place) {
      const { bytes, output, pkg } = await tool()
      const wrong = bytes.slice()
      wrong[0] = 1
      let loads = 0
      const { runtime } = place
      await runtime.programs.onDemand(pkg(() => new Response(++loads === 2 ? wrong : bytes)))
      const first = await runIn(place, PATH)
      const refused = await runtime.filesystem.readFile(PATH).then(
        () => false,
        () => true,
      )
      const empty = (await pending(place)) === output.sha256
      const { stdout } = await runtime.run(PATH, ["self"])
      return [
        first,
        refused,
        empty,
        (await digestOf(stdout.bytes.slice())) === output.sha256,
        loads,
      ]
    },
  },
  {
    name: "uninstall aborts a streamed download and a fresh installation can run",
    right: [true, true, PRINTED],
    async got(place) {
      const { bytes, pkg } = await tool()
      const asked = Promise.withResolvers<void>()
      let stopped = false
      const source = () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull() {
                asked.resolve()
              },
              cancel() {
                stopped = true
              },
            },
            { highWaterMark: 0 },
          ),
        )
      const { programs } = place.runtime
      await programs.onDemand(pkg(source))
      const loading = programs.preload(NAME).catch(() => false)
      await asked.promise
      await programs.get(NAME)!.remove()
      await programs.onDemand(pkg(() => new Response(bytes)))
      return [(await loading) === false, stopped, await runIn(place, PATH)]
    },
  },
  {
    name: "a saved installed file releases its contents on the next streamed start and stays pending on disk",
    right: [true, PRINTED, true, true],
    async got(place) {
      const { bytes, output, pkg } = await tool()
      const options = saved("streamed-file")
      const install = (own: Place) => installPrograms(own.runtime, [pkg(() => new Response(bytes))])
      const filled = await withOptions(place, options, async (own) => {
        await install(own)
        await own.runtime.filesystem.readFile(PATH)
        return (await pending(own)) === undefined
      })
      const started = await withOptions(place, options, async (own) => {
        await own.runtime.programs.ready
        if ((await pending(own)) !== undefined) throw new Error("missing saved contents")
        await install(own)
        return [await runIn(own, PATH), (await pending(own)) === output.sha256]
      })
      const stayed = await withOptions(place, options, async (own) => {
        await own.runtime.programs.ready
        return (await pending(own)) === output.sha256
      })
      return [filled, ...started, stayed]
    },
  },
]
