/** Programs whose forks' copies come in two files, under Bun. The suite `forks` does much more of it in the browsers. */
import { beforeAll, expect } from "bun:test"
import { bootWith } from "../check.ts"
import { loadWafflifyCompanion } from "../../../interrupt/wafflify.ts"
import { companionOf } from "../../../kernel/worker/compile.ts"
import type { PackedProgram } from "../../../kernel/worker/pack.ts"
import { sh } from "./driver.ts"
import { NO_MEMORY } from "./made-copies.ts"
import { EAGAIN } from "../../../kernel/abi/wire.ts"
import type { HostOptions } from "../../../kernel/worker/options.ts"
import { type Compiled, engine } from "../../../kernel/worker/program.ts"
import { Doing, G } from "../../../kernel/tables/layout.ts"
import { type ForkList, packed } from "../packed.ts"
import { RELEASE, SCRATCH, WAFFLIFY } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { undone } from "../../../kernel/worker/undo.ts"
import { auditKernel } from "../audit/kernel.ts"

const usual = (await Bun.file(`${import.meta.dir}/fork-lists/bash.json`).json()) as ForkList
/** On the stack for `x=$(...)`, and not for `(...)`. */
const FOR_SUBSTITUTION = 596
const list = { ...usual, functions: usual.functions.filter((each) => each !== FOR_SUBSTITUTION) }
/** What bash ends with that can't fork. */
const CANNOT_FORK = 254
let source: Uint8Array<ArrayBuffer>
let split: PackedProgram
beforeAll(async () => {
  if (RELEASE === "") return
  source = await Bun.file(`${RELEASE}/bash.wasm`).bytes()
  split = await packed("bash", source, { list })
})

/** As a page makes them of the packed program. */
async function allCopies(): Promise<Uint8Array<ArrayBuffer>> {
  const synthesize = await loadWafflifyCompanion(Bun.pathToFileURL(WAFFLIFY))
  return companionOf(undone(split.bytes), (from) => synthesize(from).bytes)
}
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
      companion: async (_program, at) => {
        asked.push(at)
        return { module: await WebAssembly.compile(files.copies[at]!), hasAll: false }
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

/** What another Worker that has compiled the program knows of it. */
function known(host: SuspendHost): Compiled {
  const { id, module, first, outside, again, shared, long, tables, fork } = host.programs.of(0)
  return { id, module: module!, first, outside, again, shared, long, tables, fork }
}

testReleased(
  "what the program saved shows that a copy is missing, and nothing is forked before that is here",
  async () => {
    const { host, asked, run } = await start(split, { foresees: false })
    expect((await run("(echo a); :")).out).toBe("a\n")
    expect(asked).toEqual([0])
    expect((await run("x=$(echo b); echo got $x")).out).toBe("got b\n")
    expect(asked).toEqual([0, 1])
    expect(host.counters.unforeseen).toBe(1)
    expect(auditKernel(host.kernel)).toEqual([])
  },
)
testReleased("without room for that copy the program ends, and the next one goes on", async () => {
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
  expect(auditKernel(host.kernel)).toEqual([])
})
testReleased(
  "copies that come from another Worker just before the program unwinds are used",
  async () => {
    const { host, run } = await start(split, { foresees: false })
    await run("(echo a); :")
    const { companions } = host.programs.of(0)
    const all = companions.concat(await WebAssembly.compile(split.copies[1]!))
    const reserve = host.forkReserve.bind(host)
    host.forkReserve = (p) => {
      const answer = reserve(p)
      if (answer === 0) host.learn({ ...known(host), companions: all })
      return answer
    }
    expect((await run("x=$(echo b); echo got $x")).out).toBe("got b\n")
    expect(auditKernel(host.kernel)).toEqual([])
  },
)
testReleased("a program that forks often gets all copies, and does not wait for them", async () => {
  const arrives = Promise.withResolvers<void>()
  const asked: number[] = []
  const { host, run } = await start(split, {
    foresees: false,
    companion: async (_program, at) => {
      asked.push(at)
      if (at === 1) await arrives.promise
      return { module: await WebAssembly.compile(split.copies[at]!), hasAll: false }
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
  expect(host.programs.of(0).isWhole).toBe(true)
})
testReleased(
  "copies for which there is no memory ahead of time take nothing from others",
  async () => {
    const asked: number[] = []
    const { host, run } = await start(split, {
      foresees: false,
      companion: async (_program, at) => {
        asked.push(at)
        if (at === 1) throw NO_MEMORY
        return { module: await WebAssembly.compile(split.copies[at]!), hasAll: false }
      },
    })
    const exhausted = (): number => Atomics.load(host.kernel.words, G.Exhausted)
    const before = exhausted()
    expect((await run("i=0; while [ $i -lt 110 ]; do (:); i=$((i+1)); done; echo $i")).out).toBe(
      "110\n",
    )
    expect(asked).toEqual([0, 1])
    expect([exhausted(), host.counters.starved]).toEqual([before, 0])
    // This Worker knows of it nevertheless: the next parent makes sure first that it can go on.
    expect(host.instances.mayRefuse(1)).toBe(true)
  },
)
testReleased(
  "a fork that waits for one file goes on with the other when another Worker has the first",
  async () => {
    const asked: number[] = []
    const said: string[] = []
    const first = await WebAssembly.compile(split.copies[0]!)
    const { host, run } = await start(split, {
      diagnostic: (text) => void said.push(text),
      companion: async (_program, at) => {
        asked.push(at)
        if (at === 1) return { module: await WebAssembly.compile(split.copies[1]!), hasAll: false }
        // It comes while this Worker waits for the others to give up memory.
        if (asked.length === 3)
          setTimeout(() => host.learn({ ...known(host), companions: [first] }))
        throw NO_MEMORY
      },
    })
    // Bun shows no numbers of functions, so this fork needs both.
    expect(await run("(echo a); :")).toMatchObject({ out: "a\n", status: 0 })
    expect(asked).toEqual([0, 0, 0, 1])
    expect(said).toEqual([])
    expect(host.programs.of(0).isWhole).toBe(true)
    expect(auditKernel(host.kernel)).toEqual([])
  },
)
/** Its child computes for longer than a turn, so the parent goes on in an instance of its own. It needs both files. */
const COMPUTES = "x=$(i=0; while [ $i -lt 30000 ]; do i=$((i+1)); done; echo b); echo got $x"
testReleased("a parent goes on with copies that came after its instance was reserved", async () => {
  const asked: number[] = []
  const { host, run } = await start(split, {
    foresees: false,
    sliceMs: 1,
    companion: async (_program, at) => {
      asked.push(at)
      if (asked.length === 1) throw NO_MEMORY
      return { module: await WebAssembly.compile(split.copies[at]!), hasAll: false }
    },
  })
  expect((await run("(echo a); :")).out).toBe("a\n")
  // From now on a parent reserves one before it forks, and that has the first file.
  expect(asked).toEqual([0, 0])
  expect(await run(COMPUTES)).toMatchObject({ out: "got b\n", status: 0 })
  expect(asked).toEqual([0, 0, 1])
  expect(host.counters.unforeseen).toBe(1)
  expect(auditKernel(host.kernel)).toEqual([])
})
testReleased(
  "a parent hears that there is no memory for it after it has waited for a late copy",
  async () => {
    const asked: number[] = []
    const { host, run } = await start(split, {
      foresees: false,
      sliceMs: 1,
      companion: async (_program, at) => {
        asked.push(at)
        if (asked.length === 2) throw NO_MEMORY
        return { module: await WebAssembly.compile(split.copies[at]!), hasAll: false }
      },
    })
    expect((await run("(echo a); :")).out).toBe("a\n")
    host.slots.makeRoom()
    const { doing } = engine
    let copies = 0
    // The shell gets its own two files, and then there is no other instance.
    engine.doing = (what) => {
      if (what === Doing.NewCompanion && ++copies > 2) throw new RangeError("Out of memory")
      return doing(what)
    }
    try {
      const { out, err, status } = await run(
        "x=$(while kill -0 $$ 2>/dev/null; do :; done); echo got",
      )
      expect({ out, status }).toEqual({ out: "", status: CANNOT_FORK })
      expect(err).toContain("fork: Out of memory")
    } finally {
      engine.doing = doing
    }
    expect(asked).toEqual([0, 1, 1])
    expect((await run("x=$(echo b); echo got $x")).out).toBe("got b\n")
    expect(auditKernel(host.kernel)).toEqual([])
  },
)
testReleased.each([
  ["while there is no memory for its copies", false],
  ["when the tries for its copies have failed", true],
] as const)(
  "a fork that finds no free process %s starts anew the next time",
  async (_when, isAtEnd) => {
    let tries = 0
    let lacks = true
    const { host, run } = await start(split, {
      foresees: false,
      // The fork hears of the failure after this.
      diagnostic: () => fill(isAtEnd),
      companion: async (_program, at) => {
        fill(++tries === 2 && !isAtEnd)
        if (lacks) throw NO_MEMORY
        return { module: await WebAssembly.compile(split.copies[at]!), hasAll: false }
      },
    })
    const fill = (now: boolean): void => {
      if (now) host.kernel.words[G.ProcessLimit] = 1
    }
    const counts = (): number[] => [tries, Atomics.load(host.kernel.words, G.Exhausted)]
    let told: number[] | undefined
    const reserve = host.forkReserve.bind(host)
    host.forkReserve = (p) => {
      // Bash forks again after a second. Until then nobody tries for it, or asks for memory.
      if (told && lacks) expect(counts()).toEqual(told)
      lacks &&= told === undefined
      const answer = reserve(p)
      if (answer !== -EAGAIN) return answer
      told = counts()
      host.kernel.words[G.ProcessLimit] = 0
      return answer
    }
    const { out, err, status } = await run("(echo child); echo after $?")
    expect({ out, status }).toEqual({ out: "child\nafter 0\n", status: 0 })
    expect(err).toContain("Resource temporarily unavailable")
    expect(tries).toBe(told![0]! + 1)
    expect(auditKernel(host.kernel)).toEqual([])
  },
)
testReleased("a stack that nobody can read before the fork needs all copies", async () => {
  // Bun shows no numbers of functions, so this kernel cannot know which ones are there.
  const { host, asked, run } = await start(split)
  expect((await run("(echo a); :")).out).toBe("a\n")
  expect(asked).toEqual([0, 1])
  expect(host.counters.unforeseen).toBe(0)
})
testReleased("copies made in the page are all that a program needs", async () => {
  for (const missing of [0, 1]) {
    const asked: number[] = []
    const { host, run } = await start(split, {
      foresees: false,
      companion: async (_program, at) => {
        asked.push(at)
        const isMade = at === missing
        const copies = isMade ? await allCopies() : split.copies[at]!
        return { module: await WebAssembly.compile(copies), hasAll: isMade }
      },
    })
    expect((await run("(echo a); x=$(echo b); echo got $x")).out).toBe("a\ngot b\n")
    expect(asked).toEqual([0, 1].slice(0, missing + 1))
    expect(host.programs.of(0).isWhole).toBe(true)
    expect(auditKernel(host.kernel)).toEqual([])
  }
})
testReleased("a Worker with the first file takes all copies from one that made them", async () => {
  const { host, asked, run } = await start(split, { foresees: false })
  await run("(echo a); :")
  const all = await WebAssembly.compile(await allCopies())
  const before = known(host)
  host.learn({ ...before, fork: { ...before.fork!, files: 1 }, companions: [all] })
  expect(host.programs.of(0).companions).toHaveLength(2)
  expect(host.programs.of(0).isWhole).toBe(true)
  // One that is behind has nothing for this Worker any more.
  host.learn({ ...before, companions: [all, all] })
  expect(host.programs.of(0).companions).toHaveLength(2)
  expect((await run("x=$(echo b); echo got $x")).out).toBe("got b\n")
  expect(asked).toEqual([0])
  expect(auditKernel(host.kernel)).toEqual([])
})
