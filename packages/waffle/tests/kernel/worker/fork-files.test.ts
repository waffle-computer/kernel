/** Programs whose forks' copies come in two files, under Bun. The suite `forks` does much more of it in the browsers. */
import { beforeAll, expect } from "bun:test"
import { loadWafflifyCompanion } from "../../../interrupt/wafflify.ts"
import { bootWith } from "../check.ts"
import { companionOf } from "../../../kernel/worker/compile.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import type { HostOptions } from "../../../kernel/worker/options.ts"
import { type ForkList, packed, type PackedProgram, usualAndRest } from "../packed.ts"
import { engine } from "../../../kernel/worker/program.ts"
import { Doing } from "../core.ts"
import { FORK_TOOL, RELEASE, SCRATCH, WAFFLIFY } from "../places.ts"
import { testSplit } from "../program-tests.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"

const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
const make = {
  all: (source: Uint8Array) => companionOf(source, (whole) => synthesize(whole).bytes),
  parts: usualAndRest,
}
const usual = (await Bun.file(`${import.meta.dir}/fork-lists/bash.json`).json()) as ForkList
/** On the stack for `x=$(...)`, and not for `(...)`. */
const FOR_SUBSTITUTION = 596
const list = { ...usual, functions: usual.functions.filter((each) => each !== FOR_SUBSTITUTION) }
let source: Uint8Array<ArrayBuffer>
let split: PackedProgram
beforeAll(async () => {
  if (RELEASE === "" || FORK_TOOL === "") return
  source = await Bun.file(`${RELEASE}/bash.wasm`).bytes()
  split = await packed("bash", source, make, { list })
})

async function start(
  files: PackedProgram,
  options: Partial<HostOptions> = {},
  id = "bash",
): Promise<{ host: SuspendHost; asked: number[]; run: (script: string) => ReturnType<typeof sh> }> {
  const asked: number[] = []
  const file = `${SCRATCH}/fork-files-${process.pid}-${id}.wasm`
  await Bun.write(file, files.bytes)
  const host = await bootWith(
    [{ id, path: `/usr/bin/${id}`, aliases: [] }],
    () => file,
    undefined,
    {
      diagnostic: () => {},
      companion: async (_source, _module, at) => {
        asked.push(at)
        return WebAssembly.compile(files.copies[at]!)
      },
      ...options,
    },
  )
  await Bun.file(file).delete()
  return {
    host,
    asked,
    run: (script) => sh(host, script, { argv: [`/usr/bin/${id}`, "-c", script] }),
  }
}

testSplit("a list is used only for the build that it was made from", async () => {
  expect(split.copies.length).toBe(2)
  const old = await packed("bash", source, make, { list: { ...list, build: "0".repeat(64) } })
  expect(old.copies.length).toBe(1)
  expect(old.note).toContain("another build")
})
testSplit(
  "what the program saved shows that a copy is missing, and nothing is forked before that is here",
  async () => {
    const { host, asked, run } = await start(split, { foresees: false })
    expect((await run("(echo a); :")).out).toBe("a\n")
    expect(asked).toEqual([0])
    expect((await run("x=$(echo b); echo got $x")).out).toBe("got b\n")
    expect(asked).toEqual([0, 1])
    expect(host.counters.unforeseen).toBe(1)
    expect(host.kernel.audit()).toEqual([])
  },
)
testSplit("without room for that copy the program ends, and the next one goes on", async () => {
  const { host, asked, run } = await start(split, { foresees: false })
  expect((await run("(echo a); :")).out).toBe("a\n")
  const { doing } = engine
  let refused = 0
  engine.doing = (what) => {
    // Only the second file is new to this instance.
    if (what !== Doing.NewCompanion || asked.length < 2 || refused > 0) return doing(what)
    refused++
    throw new RangeError("Out of memory")
  }
  try {
    const { out, status } = await run("x=$(echo b); echo got $x")
    expect({ out, status, refused }).toEqual({ out: "", status: 137, refused: 1 })
  } finally {
    engine.doing = doing
  }
  expect((await run("x=$(echo b); echo got $x")).out).toBe("got b\n")
  expect(host.kernel.audit()).toEqual([])
})
testSplit(
  "copies that come from another Worker just before the program unwinds are used",
  async () => {
    const { host, run } = await start(split, { foresees: false })
    await run("(echo a); :")
    const { companions } = host.programOf(0)
    const all = companions.concat(await WebAssembly.compile(split.copies[1]!))
    const reserve = host.forkReserve.bind(host)
    host.forkReserve = (p) => {
      const answer = reserve(p)
      const { id, module, first, again, shared, long, tables, fork } = p.image!.program
      const known = { id, module: module!, first, again, shared, long, tables, fork }
      if (answer === 0) host.learn({ ...known, companions: all })
      return answer
    }
    expect((await run("x=$(echo b); echo got $x")).out).toBe("got b\n")
    expect(host.kernel.audit()).toEqual([])
  },
)
testSplit("a program that forks often gets all copies, and does not wait for them", async () => {
  const arrives = Promise.withResolvers<void>()
  const asked: number[] = []
  const { host, run } = await start(split, {
    foresees: false,
    companion: async (_source, _module, at) => {
      asked.push(at)
      if (at === 1) await arrives.promise
      return WebAssembly.compile(split.copies[at]!)
    },
  })
  const forks = (count: number): string =>
    `i=0; while [ $i -lt ${count} ]; do (:); i=$((i+1)); done; echo $i`
  expect((await run(forks(90))).out).toBe("90\n")
  expect(asked).toEqual([0])
  expect((await run(forks(90))).out).toBe("90\n")
  expect(asked).toEqual([0, 1])
  arrives.resolve()
  expect((await run("x=$(echo b); echo got $x")).out).toBe("got b\n")
  expect(asked).toEqual([0, 1])
  expect(host.programOf(0).isWhole).toBe(true)
})
testSplit("a stack that nobody can read before the fork needs all copies", async () => {
  // Bun shows no numbers of functions, so this kernel cannot know which ones are there.
  const { host, asked, run } = await start(split)
  expect((await run("(echo a); :")).out).toBe("a\n")
  expect(asked).toEqual([0, 1])
  expect(host.counters.unforeseen).toBe(0)
})
testSplit("copies for another build are refused, and the program goes on", async () => {
  const dash = await Bun.file(`${RELEASE}/dash.wasm`).bytes()
  // One more section, with the name "x".
  const other = new Uint8Array(Buffer.concat([dash, new Uint8Array([0, 2, 1, 120])]))
  const [ours, theirs] = (await Promise.all(
    [dash, other].map((each) => packed("dash", each, make, { insideBytes: 0 })),
  )) as [PackedProgram, PackedProgram]
  let said = ""
  const { run, host } = await start(
    ours,
    {
      diagnostic: (text) => void (said += text),
      companion: async () => WebAssembly.compile(theirs.copies[0]!),
    },
    "dash",
  )
  const got = await run("trap 'echo ends' EXIT; (echo a); :")
  expect(got.err).toContain("Cannot fork")
  expect(got.out).toBe("ends\n")
  expect(said).toContain("from another build")
  expect(host.kernel.audit()).toEqual([])
})
