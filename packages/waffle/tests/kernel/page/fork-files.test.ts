/** The files that the page loads for `fork`: one request for all who wait, and an answer whatever becomes of it. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { RuntimeFileError, RuntimeFileFailure } from "../../../core/control/runtime-file-error.ts"
import { EIO, ENOMEM } from "../../../kernel/abi/wire.ts"
import { ForkFiles, type ForkFilesOptions } from "../../../kernel/page/fork/files.ts"
import type {
  CopiesFile,
  ForkFileAnswer,
  ForkFileReply,
  ForkFileRequest,
} from "../../../kernel/worker/fork-files.ts"
import { withSection } from "../../../kernel/worker/pack.ts"
import { type Endless, endlessModule, endlessPage } from "../endless.ts"
import { sha256Of } from "../packed.ts"
import { SCRATCH } from "../places.ts"

const TOOL = Bun.file(new URL("../../../interrupt/wafflify.wasm", import.meta.url))
/** For a server that says nothing. */
const LIMIT_MS = 50
/** The same for a test that has to do something before it is over. */
const LONG_LIMIT_MS = 500
/** Longer than any test. A busy computer may need long to load and compile a file, and that is no failure. */
const NEVER_MS = 600_000
const silent = (): Promise<Response> => new Promise(() => {})
const missing = (): Response => new Response("", { status: 404 })
const busy = (): Response => new Response("", { status: 503 })
const right = (): Response => new Response(TOOL)
/** A module without any function. */
const EMPTY = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
const another = (): Response =>
  new Response(EMPTY, { headers: { "Content-Type": "application/wasm" } })

let server: ReturnType<typeof Bun.serve> | undefined
afterEach(() => server?.stop(true))

type Give = () => Response | Promise<Response>
/** What the page has of programs. A test says so. */
let bytesOf: ForkFilesOptions["programBytes"]
beforeEach(() => (bytesOf = () => Promise.reject(new Error("nobody asks for them here"))))
/** A page whose server gives these answers in turn. */
const scene = (...answers: readonly Give[]) => limitedScene(NEVER_MS, ...answers)
/** The limit counts as long as there is still a silent answer to come. */
function limitedScene(limitMs: number, ...answers: readonly Give[]) {
  const requests: string[] = []
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => answers[requests.push(request.url) - 1]!(),
  })
  const told: unknown[] = []
  const url = new URL("/wafflify.wasm", server.url)
  const files = new ForkFiles({
    tool: () => url.href,
    programBytes: (...given) => bytesOf(...given),
    onError: (error) => told.push(error),
    get limitMs() {
      return answers.slice(requests.length).includes(silent) ? limitMs : NEVER_MS
    },
  })
  /** One that can only ask, and that hears of its last request. `takes` may refuse an answer on its way. */
  let last = 0
  const ask = (
    wanted?: CopiesFile | number,
    takes: (answer: ForkFileAnswer) => void = () => {},
  ): Asked => {
    const { promise, resolve } = Promise.withResolvers<ForkFileAnswer>()
    const forkFile = ++last
    const worker = {
      postMessage(reply: ForkFileReply) {
        takes(reply.answer)
        if (reply.forkFile === forkFile) resolve(reply.answer)
      },
    } as unknown as Worker
    files.hear(worker, { forkFile, ...asked(wanted) })
    return { answer: promise, worker, leave: () => files.hear(worker, { forkFile, isOver: true }) }
  }
  const at = (path: string): string => new URL(path, url).href
  return { files, told, requests, ask, url, at }
}
const asked = (wanted?: CopiesFile | number): Omit<ForkFileRequest, "forkFile"> =>
  typeof wanted === "number" ? { bytesOf: wanted } : { copies: wanted }
interface Asked {
  readonly answer: Promise<ForkFileAnswer>
  readonly worker: Worker
  readonly leave: () => void
}

test("all who wait get the same tool, and so does one who comes later", async () => {
  const { requests, ask, told } = scene(right)
  const answers = await Promise.all([ask(), ask()].map(({ answer }) => answer))
  answers.push(await ask().answer)
  for (const answer of answers) expect(answer).toHaveProperty("module")
  expect(requests).toHaveLength(1)
  expect(told).toEqual([])
})
test("a failure is told once, and the next one asks again", async () => {
  const { requests, ask, told, url } = scene(missing, right)
  const failed = await Promise.all([ask(), ask()].map(({ answer }) => answer))
  expect(failed).toEqual([{ errno: EIO }, { errno: EIO }])
  expect(told).toEqual([new RuntimeFileError(url, RuntimeFileFailure.REFUSED, { status: 404 })])
  expect(await ask().answer).toHaveProperty("module")
  expect(requests).toHaveLength(2)
})
test("another module is not taken for the tool", async () => {
  const { ask, told } = scene(another, right)
  expect(await ask().answer).toEqual({ errno: EIO })
  expect(told).toMatchObject([{ reason: RuntimeFileFailure.INVALID, status: 200 }])
  expect(await ask().answer).toHaveProperty("module")
})
for (const [what, answers] of [
  ["says nothing", [silent]],
  ["says nothing the second time", [busy, silent]],
] as const)
  test(`a server that ${what} is given up after one limit`, async () => {
    const { ask, told, requests } = limitedScene(LIMIT_MS, ...answers)
    expect(await ask().answer).toEqual({ errno: EIO })
    expect(told).toMatchObject([
      { reason: RuntimeFileFailure.UNREACHABLE, cause: { name: "DownloadTimeout" } },
    ])
    expect(requests).toHaveLength(answers.length)
  })
test("one that stays hears of the failure when another one has left", async () => {
  const { ask, told, requests } = limitedScene(LONG_LIMIT_MS, silent)
  const [leaves, stays] = [ask(), ask()]
  while (requests.length === 0) await Bun.sleep(1)
  leaves.leave()
  expect(await stays.answer).toEqual({ errno: EIO })
  expect(told).toHaveLength(1)
  expect(requests).toHaveLength(1)
})
for (const [who, leave] of [
  ["the program", ({ leave }: Asked) => leave()],
  ["its Worker", ({ worker }: Asked, files: ForkFiles) => files.forget(worker)],
] as const)
  test(`a request is given up without a word when ${who} is gone`, async () => {
    const { files, requests, ask, told } = limitedScene(LONG_LIMIT_MS, silent, right)
    const asked = ask()
    while (requests.length === 0) await Bun.sleep(1)
    leave(asked, files)
    // Longer than the limit, which would be an error.
    await Bun.sleep(LONG_LIMIT_MS + LIMIT_MS)
    expect(told).toEqual([])
    expect(await ask().answer).toHaveProperty("module")
  })

test("a tool for which the page had no memory is not loaded past the browser's cache", async () => {
  const { ask, told } = scene(right, right)
  const loads = spyOn(globalThis, "fetch")
  const compiles = spyOn(WebAssembly, "compileStreaming").mockRejectedValueOnce(
    new RangeError("WebAssembly.compileStreaming(): Out of memory"),
  )
  try {
    expect(await ask().answer).toEqual({ errno: ENOMEM })
    expect(await ask().answer).toHaveProperty("module")
    expect(loads.mock.calls.map(([, request]) => request?.cache)).toEqual(["default", "default"])
  } finally {
    compiles.mockRestore()
    loads.mockRestore()
  }
  expect(told).toEqual([])
})

/** A browser that has no memory for a module on its way. */
const refuses = (answer: ForkFileAnswer): void => {
  if ("module" in answer) throw new RangeError("no memory for the message")
}
test("who can't be sent the module hears that there is no memory, and the others get it", async () => {
  const { ask, requests, told } = scene(right)
  const all = [ask(undefined, refuses), ask(), ask(undefined, refuses), ask()]
  const [one, two, three, four] = await Promise.all(all.map(({ answer }) => answer))
  expect([one, three]).toEqual([{ errno: ENOMEM }, { errno: ENOMEM }])
  for (const answer of [two, four]) expect(answer).toHaveProperty("module")
  // It is there already for one who comes later.
  expect(await ask(undefined, refuses).answer).toEqual({ errno: ENOMEM })
  expect(requests).toHaveLength(1)
  expect(told).toEqual([])
})
test("a Worker that can't be sent anything keeps nobody else from the file, and the page's owner hears of it", async () => {
  const { ask, requests, told } = scene(right)
  const cause = new RangeError("no memory for any message")
  const deaf = (): never => {
    throw cause
  }
  const others = [ask(), ask(undefined, deaf), ask(), ask(undefined, deaf), ask()]
    .filter((_, at) => at % 2 === 0)
    .map(({ answer }) => answer)
  for (const answer of await Promise.all(others)) expect(answer).toHaveProperty("module")
  expect(told).toEqual([
    new Error("A fork can't go on, because its Worker can't be told", { cause }),
  ])
  // One who comes later is answered at once.
  expect(await ask().answer).toHaveProperty("module")
  expect(requests).toHaveLength(1)
})

// Copies that the build has made

const PROGRAM = 7
/** Stands for a file of copies of this build. */
const fileOf = (build: string): Uint8Array<ArrayBuffer> =>
  withSection(EMPTY, "x", new TextEncoder().encode(build))
const copiesOf = (build: string) => (): Response =>
  new Response(fileOf(build), { headers: { "Content-Type": "application/wasm" } })
const NEW = sha256Of(fileOf("new"))
const NEW_BYTES = fileOf("new").length
const wanted = (file = 0): CopiesFile => ({
  program: PROGRAM,
  file,
  content: { bytes: NEW_BYTES, sha256: NEW },
})

test("copies come from the address of the program, with their hash in it, once for all", async () => {
  const { files, requests, ask, told, at } = scene(copiesOf("new"), copiesOf("new"))
  files.place(PROGRAM, [at("/a/tool.fork.wasm?token=1&sha256=mine"), at("/b/rest.wasm")])
  const both = await Promise.all([ask(wanted()), ask(wanted())].map(({ answer }) => answer))
  for (const answer of both) expect(answer).toHaveProperty("module")
  expect(await ask(wanted(1)).answer).toHaveProperty("module")
  expect(requests).toEqual([
    at(`/a/tool.fork.wasm?token=1&sha256=${NEW}`),
    at(`/b/rest.wasm?sha256=${NEW}`),
  ])
  expect(told).toEqual([])
})
for (const [what, first] of Object.entries({ missing, busy, another, old: copiesOf("old") }))
  test(`a wrong answer (${what}) is no failure when the next one is right`, async () => {
    // A server that is down for a moment is asked once more before that.
    const wrong = what === "busy" ? [first, first] : [first]
    const { files, requests, ask, told, at } = scene(...wrong, copiesOf("new"))
    files.place(PROGRAM, [at("/tool.fork.wasm")])
    expect(await ask(wanted()).answer).toHaveProperty("module")
    expect(requests).toHaveLength(wrong.length + 1)
    expect(told).toEqual([])
  })
test("copies that never come are told once, and the next one asks again", async () => {
  const { files, requests, ask, told, at } = scene(missing, copiesOf("old"), copiesOf("new"))
  files.place(PROGRAM, [at("/tool.fork.wasm")])
  expect(await ask(wanted()).answer).toEqual({ errno: EIO })
  expect(told).toMatchObject([
    {
      name: "RuntimeFileError",
      reason: RuntimeFileFailure.INVALID,
      url: at(`/tool.fork.wasm?sha256=${NEW}`),
      status: 200,
      cause: { message: expect.stringContaining(`${sha256Of(fileOf("old"))}, but ${NEW} is`) },
    },
  ])
  expect(await ask(wanted()).answer).toHaveProperty("module")
  expect(requests).toHaveLength(3)
  expect(told).toHaveLength(1)
})

test("a file that goes on after its end is read no further, and the page closes its connections", async () => {
  const all = [endlessModule(fileOf("new")), endlessModule(fileOf("new"))]
  const { files, ask, told, at } = scene(
    ...all.map(
      ({ answer }) =>
        () =>
          answer,
    ),
  )
  files.place(PROGRAM, [at("/tool.fork.wasm")])
  expect(await ask(wanted()).answer).toEqual({ errno: EIO })
  expect(told).toMatchObject([
    {
      reason: RuntimeFileFailure.INVALID,
      status: 200,
      cause: { message: expect.stringContaining(`more than the ${NEW_BYTES} bytes`) },
    },
  ])
  await Promise.all(all.map(({ closed }) => closed))
})
for (const [what, status, reason] of [
  ["a page in place of the file", 200, RuntimeFileFailure.INVALID],
  ["a refusal", 404, RuntimeFileFailure.REFUSED],
] as const)
  test(`${what} that never ends is no longer read once the load has failed`, async () => {
    const all: readonly Endless[] = [1, 2, 3].map(() => endlessPage(status))
    const { files, ask, told, at } = scene(
      ...all.map(
        ({ answer }) =>
          () =>
            answer,
      ),
    )
    files.place(PROGRAM, [at("/tool.fork.wasm")])
    // Two for the copies, and one for the tool.
    expect(await ask(wanted()).answer).toEqual({ errno: EIO })
    expect(await ask().answer).toEqual({ errno: EIO })
    expect(told).toMatchObject([
      { reason, status },
      { reason, status },
    ])
    await Promise.all(all.map(({ closed }) => closed))
  })
test("without an address nothing is loaded, and only a missing one of several is a mistake", async () => {
  const { files, requests, ask, told, at } = scene()
  expect(await ask(wanted()).answer).toEqual({ errno: EIO })
  expect(told).toEqual([])
  files.place(PROGRAM, [at("/tool.fork.wasm")])
  expect(await ask(wanted(1)).answer).toEqual({ errno: EIO })
  expect(told.map(String)).toEqual([
    "Error: a program has more files of copies for fork than its receipt names",
  ])
  expect(requests).toEqual([])
})
test("an address that is no server's stays as it is", async () => {
  const { files, ask, told } = scene()
  const blobOf = (build: string): string =>
    URL.createObjectURL(new Blob([fileOf(build)], { type: "application/wasm" }))
  const [blob, old] = [blobOf("new"), blobOf("old")] as const
  files.place(PROGRAM, [blob, old])
  expect(await ask(wanted()).answer).toHaveProperty("module")
  expect(told).toEqual([])
  expect(await ask(wanted(1)).answer).toEqual({ errno: EIO })
  expect(told).toMatchObject([{ reason: RuntimeFileFailure.INVALID, url: old }])
  for (const url of [blob, old]) URL.revokeObjectURL(url)
})
test("a file on this computer has to have the right content too", async () => {
  const { files, ask, told } = scene()
  const local = ["new", "old"].map((build) =>
    Bun.file(`${SCRATCH}/fork-files-${process.pid} #${build}.wasm`),
  )
  await Promise.all([local[0]!.write(fileOf("new")), local[1]!.write(fileOf("old"))])
  const urls = local.map(({ name }) => Bun.pathToFileURL(name!).href)
  files.place(PROGRAM, urls)
  expect(await ask(wanted()).answer).toHaveProperty("module")
  expect(await ask(wanted(1)).answer).toEqual({ errno: EIO })
  expect(told).toMatchObject([{ reason: RuntimeFileFailure.INVALID, url: urls[1] }])
  await Promise.all(local.map((file) => file.delete()))
})
test("the first addresses for a program stay", async () => {
  const { files, requests, ask, told, at } = scene(copiesOf("new"))
  files.place(PROGRAM, [at("/first.wasm")])
  files.place(PROGRAM, [at("/second.wasm")])
  expect(await ask(wanted()).answer).toHaveProperty("module")
  expect(requests).toEqual([at(`/first.wasm?sha256=${NEW}`)])
  expect(told).toEqual([])
})
test("a Worker that ends while others wait for another file changes nothing for them", async () => {
  const { files, requests, ask, told, at } = scene(silent, right, copiesOf("new"))
  files.place(PROGRAM, [at("/tool.fork.wasm")])
  const ends = ask(wanted())
  while (requests.length === 0) await Bun.sleep(1)
  const stays = ask()
  files.forget(ends.worker)
  expect(await stays.answer).toHaveProperty("module")
  // What nobody waited for any more was no failure.
  expect(await ask(wanted()).answer).toHaveProperty("module")
  const copies = at(`/tool.fork.wasm?sha256=${NEW}`)
  expect(requests).toEqual([copies, at("/wafflify.wasm"), copies])
  expect(told).toEqual([])
})

// Programs whose copies a Worker makes

const BYTES = fileOf("program")
test("a program's bytes are got once for all who wait, and again for one who comes later", async () => {
  const { ask, told, requests } = scene()
  const programs: number[] = []
  const gate = Promise.withResolvers<Uint8Array>()
  bytesOf = (program) => (programs.push(program), gate.promise)
  const both = [ask(PROGRAM), ask(PROGRAM)].map(({ answer }) => answer)
  // A message would take the whole buffer along.
  gate.resolve(new Uint8Array(BYTES.length * 2).subarray(0, BYTES.length))
  for (const answer of await Promise.all(both)) {
    const { bytes } = answer as { readonly bytes: Uint8Array }
    expect([bytes.length, bytes.buffer.byteLength]).toEqual([BYTES.length, BYTES.length])
  }
  await ask(PROGRAM).answer
  expect(programs).toEqual([PROGRAM, PROGRAM])
  expect([told, requests]).toEqual([[], []])
})
test("bytes that can't be got are told once, and the next one asks again", async () => {
  const { ask, told } = scene()
  const failure = new Error("no server")
  bytesOf = () => Promise.reject(failure)
  const both = [ask(PROGRAM), ask(PROGRAM)].map(({ answer }) => answer)
  expect(await Promise.all(both)).toEqual([{ errno: EIO }, { errno: EIO }])
  expect(told).toEqual([failure])
  bytesOf = async () => BYTES
  expect(await ask(PROGRAM).answer).toEqual({ bytes: BYTES })
})
test("a package that fails with a RangeError is no lack of memory, and the page hears of it", async () => {
  const { ask, told } = scene()
  bytesOf = () => Promise.reject(new RangeError("Program download exceeds 9 bytes"))
  expect(await ask(PROGRAM).answer).toEqual({ errno: EIO })
  expect(told).toMatchObject([{ name: "Error", message: "Program download exceeds 9 bytes" }])
})
test("a Worker that asks for bytes that nobody needs any more gets none, and that is no failure", async () => {
  const { ask, told } = scene()
  bytesOf = async () => undefined
  expect(await ask(PROGRAM).answer).toEqual({ errno: EIO })
  expect(told).toEqual([])
})
test("bytes that never come are given up after the limit, also when whoever brings them doesn't listen", async () => {
  const { ask, told } = limitedScene(LIMIT_MS, silent)
  bytesOf = () => new Promise(() => {})
  expect(await ask(PROGRAM).answer).toEqual({ errno: EIO })
  expect(told).toMatchObject([{ name: "DownloadTimeout" }])
})
test("nobody brings bytes any more when the only one who waits for them is gone", async () => {
  const { ask, files, told } = scene()
  const signals: AbortSignal[] = []
  bytesOf = (_, signal) => (signals.push(signal), new Promise(() => {}))
  ask(PROGRAM).leave()
  files.forget(ask(PROGRAM).worker)
  expect(signals.map(({ aborted }) => aborted)).toEqual([true, true])
  await Bun.sleep(1)
  expect(told).toEqual([])
})
