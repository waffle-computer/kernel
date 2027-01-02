import { Making } from "../../../kernel/core/making.ts"
import { sourceOf } from "../../../kernel/late/source.ts"
import { expect, test } from "bun:test"
import { admit } from "../../../kernel/worker/admission/admit.ts"
import { compile } from "../../../kernel/worker/compile.ts"
import type { Program } from "../../../kernel/worker/program.ts"
import { bootWith } from "../check.ts"
import { HostSignals } from "../host-signals.ts"
import { NONE, P, Signal } from "../../../kernel/tables/layout.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { keyOfFile, sceneOf } from "../scene.ts"
import { DASH, ENV, type ExitStatus, run } from "./driver.ts"
import { build } from "./module.ts"

const LIMIT = 32
const NEVER = new Promise<never>(() => {})
const SOURCE = build({ functions: [{ export: "_start", code: [] }], pages: 1 })

test("a slow oldest compile leaves room for the newest finished files", async () => {
  const { programs } = await bootWith([], () => "")
  const module = new WebAssembly.Module(SOURCE)
  const files: Program[] = []
  const add = (count: number) => {
    for (let i = 0; i < count; i++) {
      const file = programs.in(`0:1:${files.length}`)
      file.module = module
      files.push(file)
    }
  }
  const retained = () => files.filter((file) => programs.settledIn(file.name) === file)
  add(100)
  for (let round = 0; round < 3; round++) {
    const oldest = files[files.length - LIMIT]!
    oldest.work = new AbortController()
    add(200)
    expect(programs.in(oldest.name)).toBe(oldest)
    expect(retained().map((file) => file.name)).toEqual(
      [oldest].concat(files.slice(1 - LIMIT)).map((file) => file.name),
    )
    oldest.work = undefined
    add(1000)
    expect(retained().map((file) => file.name)).toEqual(
      files.slice(-LIMIT).map((file) => file.name),
    )
  }
})

test("when every compile was busy, completion restores the limit without another insertion", async () => {
  const total = LIMIT + 3
  const allBusy = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const shared: string[] = []
  let started = 0
  const host = await bootWith([], () => "", undefined, {
    async compile(id, bytes, checked, signal) {
      if (++started === total) allBusy.resolve()
      await resume.promise
      return compile(id, bytes, { admitter: async () => admit }, checked, signal)
    },
    shareFile: ({ key }) => void shared.push(key),
  })
  const { root } = await sceneOf(host)
  const paths = Array.from({ length: total }, (_, i) => `/tool-${i}`)
  for (const path of paths) root.put(path, SOURCE, 0o755)
  const hints = paths.map((path) => host.compileAhead(path))
  try {
    await Promise.race([allBusy.promise, Promise.race(hints)])
    expect(started).toBe(total)
  } finally {
    resume.resolve()
    await Promise.all(hints)
  }
  expect(shared).toHaveLength(total)
  expect(shared.filter((key) => host.programs.settledIn(key))).toHaveLength(LIMIT)
})

testReleased(
  "processes that wait for a program run it even when it is forgotten as soon as it is compiled",
  async () => {
    const total = LIMIT + 3
    const oldest = Promise.withResolvers<void>()
    const others = Promise.withResolvers<void>()
    const compiledAgain = Promise.withResolvers<never>()
    let compiles = 0
    const host = await bootWith(
      [{ id: "dash", path: DASH, aliases: [] }],
      () => `${RELEASE}/dash.wasm`,
      undefined,
      {
        async compile(id, bytes, checked, signal) {
          if (id === NONE) {
            compiles++
            if (compiles > total) compiledAgain.reject(new Error("a file is compiled again"))
            // One that is compiled again and again would never let the test go on, so it stays here.
            const until = compiles === 1 ? oldest : others
            await (compiles > total ? NEVER : until.promise)
          }
          return compile(id, bytes, { admitter: async () => admit }, checked, signal)
        },
      },
    )
    const { root } = await sceneOf(host)
    const start = async (path: string): Promise<ExitStatus> => {
      const argv = [DASH, "-c", `exec ${path}`]
      return run(host, { argv, env: ENV, stdout: () => {}, stderr: () => {} })
    }
    const files: Program[] = []
    /** Starts these, and goes on when all of them wait for the program in the file. */
    const startAll = async (path: string, count: number): Promise<Promise<ExitStatus>[]> => {
      root.put(path, SOURCE, 0o755)
      const key = await keyOfFile(host, path)
      const started = Array.from({ length: count }, () => start(path))
      const file = host.programs.in(key)
      files.push(file)
      while (file.waiting.length < count) await Bun.sleep(1)
      return started
    }
    const first = await startAll("/tool-0", 2)
    const rest: Promise<ExitStatus>[] = []
    for (let i = 1; i < total; i++) {
      const [one] = await startAll(`/tool-${i}`, 1)
      rest.push(one!)
    }
    expect(compiles).toBe(total)
    oldest.resolve()
    const done = { code: 0, signal: 0 }
    expect(await Promise.race([Promise.all(first), compiledAgain.promise])).toEqual([done, done])
    expect(host.programs.settledIn(files[0]!.name)).toBeUndefined()
    others.resolve()
    expect(await Promise.race([Promise.all(rest), compiledAgain.promise])).toEqual(
      rest.map(() => done),
    )
    expect(compiles).toBe(total)
    expect(files.filter((file) => host.programs.settledIn(file.name) === file)).toHaveLength(LIMIT)
  },
)

test("a pending program waits for its numbered module and keeps it through file eviction", async () => {
  const host = await bootWith([], () => "", undefined, {
    want: () => {
      throw new Error("asked for the bytes of a compiled program")
    },
  })
  const scene = await sceneOf(host)
  const path = "/tool"
  const source = await sourceOf(SOURCE)
  const size = SOURCE.length
  const { vouched } = host.image
  const id = vouched.add(source, size)
  expect(vouched.compiledAt(source, size)).toBe(NONE)
  const compiled = await compile(id, SOURCE, { admitter: async () => admit })
  vouched.compiled(id)
  expect(vouched.compiledAt(source, size + 1)).toBe(NONE)
  expect(vouched.add(source, size)).toBe(id)
  scene.make([{ kind: Making.LATER, path, source, size, mode: 0o755, isOfImage: true }])
  const begin = () => run(host, { argv: [path], env: ENV, stdout: () => {}, stderr: () => {} })
  const killed = begin()
  const program = host.programs.of(id)
  while (!program.waiting.length) await Bun.sleep(1)
  const pid = host.kernel.proc(program.waiting[0]!, P.Pid)
  new HostSignals(host.kernel).kill(pid, Signal.KILL)
  expect((await killed).signal).toBe(Signal.KILL)
  expect(program.waiting).toEqual([])
  const first = begin()
  while (!program.waiting.length) await Bun.sleep(1)
  host.learn(compiled)
  const exited = { code: 0, signal: 0 }
  expect(await first).toEqual(exited)
  for (let file = 0; file <= LIMIT; file++) host.programs.in(String(file))
  expect(await begin()).toEqual(exited)
})
