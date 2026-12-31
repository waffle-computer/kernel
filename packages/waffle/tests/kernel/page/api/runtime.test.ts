/** The calls of the page that work already, on real tables and with a Worker that this thread plays. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import type { RuntimeOptions } from "../../../../runtime.ts"
import { type Behaviour, type Made, makeRuntime } from "./fake-worker.ts"
import { Errno } from "../../../../kernel/tables/layout.ts"
import { chooseForFile } from "../../scene.ts"

await chooseForFile(afterAll)

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const MANY_BYTES = 300_000
const KILL = 9
const TERM = 15

const cat: Behaviour = async ({ read, write }) => {
  for (let bytes = await read(0); bytes; bytes = await read(0)) await write(1, bytes)
  return 0
}
const programs: Record<string, Behaviour> = {
  "/bin/cat": cat,
  "/bin/tell": async ({ argv, env, write }) => {
    await write(1, `${argv.join(" ")}|${env.join(" ")}`)
    await write(2, "bad")
    return 3
  },
  "/bin/closed": async ({ isClosed }) => [0, 1, 2].filter(isClosed).length,
  "/bin/sleep": ({ sleep }) => sleep(),
  "/bin/fork": ({ sleepAndFork }) => sleepAndFork(),
  "/bin/many": async ({ write }) => {
    const isWhole = await write(1, new Uint8Array(MANY_BYTES).fill(7))
    return isWhole ? 0 : 1
  },
}
const made: Made[] = []
function make(options?: RuntimeOptions): Made {
  const all = makeRuntime(programs, options)
  made.push(all)
  return all
}
afterEach(async () => {
  for (const { runtime } of made.splice(0)) await runtime.dispose().catch(() => {})
})
const textOf = (bytes: Uint8Array | undefined): string => decoder.decode(bytes)
function streamOf(...parts: readonly string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
}

// Programs

test("a program gets its arguments and environment, and the page its output and exit code", async () => {
  const { runtime } = make()
  const { exit, stdout, stderr } = await runtime.run("/bin/tell", ["a", "b c"], { env: { X: "1" } })
  expect(exit).toEqual({ kind: "exited", code: 3, status: 3 })
  expect(textOf(stdout.bytes)).toBe("/bin/tell a b c|X=1")
  expect(textOf(stderr.bytes)).toBe("bad")
})
test("input as bytes and as a stream arrives whole, and more of it than a pipe holds", async () => {
  const { runtime } = make()
  const stdin = new Uint8Array(MANY_BYTES).map((_, at) => at % 251)
  const limitBytes = MANY_BYTES
  const { stdout } = await runtime.run("/bin/cat", [], { stdin, stdout: { limitBytes } })
  expect(stdout.bytes).toEqual(stdin)
  expect(stdout.truncated).toBe(false)
  const second = await runtime.run("/bin/cat", [], { stdin: streamOf("one ", "two") })
  expect(textOf(second.stdout.bytes)).toBe("one two")
})
test("a command ends though its input never does, and the input's source is told", async () => {
  const { runtime } = make()
  const gone = Promise.withResolvers<void>()
  const stdin = new ReadableStream<Uint8Array>({ cancel: () => gone.resolve() })
  const { exit } = await runtime.run("/bin/tell", [], { stdin })
  expect(exit).toMatchObject({ code: 3 })
  await gone.promise
})
test("closed streams are no descriptors", async () => {
  const { runtime } = make()
  const all = { stdin: "closed", stdout: "closed", stderr: "closed" } as const
  expect(await runtime.run("/bin/closed", [], all)).toMatchObject({ exit: { code: 3 } })
  expect(await runtime.run("/bin/closed")).toMatchObject({ exit: { code: 0 } })
})
test("more output than the limit is cut off, but each chunk still comes", async () => {
  const { runtime } = make()
  let count = 0
  const onChunk = (bytes: Uint8Array): undefined => {
    count += bytes.length
    // It belongs to this function, so the result must not change with it.
    bytes.fill(0)
  }
  const { stdout } = await runtime.run("/bin/many", [], { stdout: { limitBytes: 10, onChunk } })
  expect(stdout).toEqual({ bytes: new Uint8Array(10).fill(7), truncated: true })
  expect(count).toBe(MANY_BYTES)
})
test("a callback for output that throws, or that answers something, stops its command", async () => {
  const { runtime } = make()
  const fail = (): undefined => {
    throw new Error("mine")
  }
  await expect(runtime.run("/bin/many", [], { stdout: { onChunk: fail } })).rejects.toThrow("mine")
  const late = (() => Promise.reject(new Error("late"))) as unknown as () => undefined
  await expect(runtime.run("/bin/many", [], { stdout: { onChunk: late } })).rejects.toThrow(
    "must return undefined synchronously",
  )
  expect(await runtime.run("/bin/tell")).toMatchObject({ exit: { code: 3 } })
})
test("a command ends by kill, by a signal and by its deadline", async () => {
  const { runtime, started } = make()
  const running = runtime.spawn("/bin/sleep")
  while (started.length === 0) await Bun.sleep(1)
  expect(await running.kill()).toMatchObject({
    exit: { kind: "signaled", code: KILL, status: 128 + KILL },
    stopRequested: "kill",
  })
  const second = runtime.spawn("/bin/sleep")
  while (started.length === 1) await Bun.sleep(1)
  await second.signal(TERM)
  const { exit, stopRequested } = await second.result
  expect(exit).toMatchObject({ kind: "signaled", code: TERM })
  expect(stopRequested).toBeUndefined()
  const third = await runtime.run("/bin/sleep", [], { deadlineMs: 20 })
  expect(third.stopRequested).toBe("deadline")
})
test("nobody is left after a kill in the middle of a fork", async () => {
  const all = make()
  const running = all.runtime.spawn("/bin/fork")
  while (all.started.length === 0) await Bun.sleep(1)
  // A child would hold the output open, and then the result would never come.
  expect(await running.kill()).toMatchObject({ exit: { code: KILL }, stopRequested: "kill" })
  expect(all.forkAnswer).toBe(-Errno.AGAIN)
})
test("a command that is killed at once has started nothing", async () => {
  const { runtime, started } = make()
  expect(await runtime.spawn("/bin/tell").kill()).toMatchObject({
    exit: null,
    stopRequested: "kill",
  })
  expect(started).toEqual([])
})
test("many commands at the same time get their own output", async () => {
  const { runtime } = make()
  const words = Array.from({ length: 20 }, (_, at) => `word ${at}`)
  const all = await Promise.all(
    words.map((word) => runtime.run("/bin/cat", [], { stdin: encoder.encode(word) })),
  )
  expect(all.map(({ stdout }) => textOf(stdout.bytes))).toEqual(words)
})

// Starts that fail

test("a start that fails says why", async () => {
  const { runtime, beside } = make()
  await runtime.filesystem.ready()
  beside.root.put("/bin/text", encoder.encode("echo hi\n"), 0o755)
  beside.root.put("/bin/plain", encoder.encode("#!/bin/cat\n"), 0o644)
  beside.root.put("/bin/lost", encoder.encode("#!/bin/none\n"), 0o755)
  beside.root.put("/bin/loop", encoder.encode("#!/bin/loop\n"), 0o755)
  const errorOf = async (path: string, cwd = "/"): Promise<unknown> => {
    const { exit } = await runtime.run(path, [], { cwd })
    return exit?.kind === "start-failed" ? exit.error : exit
  }
  expect(await errorOf("/bin/none")).toBe("ENOENT")
  expect(await errorOf("/bin/text")).toBe("ENOEXEC")
  expect(await errorOf("/bin/plain")).toBe("EACCES")
  expect(await errorOf("/bin")).toBe("EACCES")
  expect(await errorOf("/bin/lost")).toBe("ENOENT")
  expect(await errorOf("/bin/loop")).toBe("ELOOP")
  expect(await errorOf("/bin/tell/more")).toBe("ENOTDIR")
  expect(await errorOf("/bin/tell", "/none")).toBe("ENOENT")
})
test("a script runs the program that it names", async () => {
  const { runtime, beside } = make()
  await runtime.filesystem.ready()
  beside.root.put("/bin/script", encoder.encode("#!/bin/tell -x\n"), 0o755)
  const { stdout } = await runtime.run("/bin/script", ["a"])
  expect(textOf(stdout.bytes)).toBe("/bin/tell -x /bin/script a|")
})

// Files

test("files are written, read and removed", async () => {
  const { runtime } = make()
  const { filesystem } = runtime
  await filesystem.mkdirp("/tmp/a/b")
  await filesystem.writeFile("/tmp/a/b/c", "text")
  expect(await filesystem.readText("/tmp/a/b/c")).toBe("text")
  const large = new Uint8Array(MANY_BYTES * 3).fill(5)
  await filesystem.writeFile("/tmp/large", large)
  expect(await filesystem.readFile("/tmp/large")).toEqual(large)
  expect(await filesystem.remove("/tmp/large")).toBe(true)
  expect(await filesystem.remove("/tmp/large")).toBe(false)
  expect(await filesystem.readFile("/tmp/large")).toBeUndefined()
  await expect(filesystem.writeFile("/tmp/a", "")).rejects.toThrow("/tmp/a")
})
test("watching a directory tells of new files, until it is closed", async () => {
  const { runtime } = make()
  const { filesystem } = runtime
  const names: (string | null)[] = []
  const heard = Promise.withResolvers<void>()
  let closed = 0
  const watch = filesystem.watch("/tmp", {
    onBatch: ({ events }) => {
      names.push(...events.map(({ name }) => name))
      if (names.includes("here")) heard.resolve()
    },
    onClose: () => closed++,
  })
  // It counts only from when the kernel knows of it.
  while (names.length === 0) {
    await filesystem.writeFile("/tmp/here", "1")
    await Bun.sleep(5)
  }
  await heard.promise
  watch.close()
  watch.close()
  await watch.closed
  expect(closed).toBe(1)
})

// The end

test("the end of a runtime stops its programs, and each call after it says so", async () => {
  const { runtime, started } = make()
  const { result } = runtime.spawn("/bin/sleep")
  // Not with `rejects` yet: Bun would stand still there until the end, which comes only below.
  const refused = result.catch((error: unknown) => String(error))
  while (started.length === 0) await Bun.sleep(1)
  expect(runtime.disposed).toBe(false)
  const end = runtime.dispose()
  expect(runtime.disposed).toBe(true)
  expect(runtime.dispose()).toBe(end)
  await end
  expect(await refused).toBe("Error: Runtime was disposed while running a command")
  expect(() => runtime.spawn("/bin/tell")).toThrow("Runtime is disposed")
  await expect(runtime.run("/bin/tell")).rejects.toThrow("Runtime is disposed")
  await expect(runtime.filesystem.readFile("/tmp")).rejects.toThrow("Runtime is disposed")
  expect(() => runtime.onDispose(() => {})).toThrow("Runtime is disposed")
})
test("hooks run youngest first and can still use files, and all of their errors are told", async () => {
  const { runtime } = make()
  const order: string[] = []
  await runtime.filesystem.writeFile("/tmp/kept", "still here")
  runtime.onDispose(() => {
    order.push("first")
    throw new Error("one")
  })
  runtime.onDispose(async () => {
    order.push((await runtime.filesystem.readText("/tmp/kept"))!)
    throw new Error("two")
  })
  runtime.onDispose(() => void order.push("taken back"))()
  const error = await runtime.dispose().catch((reason: unknown) => reason)
  expect(order).toEqual(["still here", "first"])
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as AggregateError).errors.map(String)).toEqual(["Error: two", "Error: one"])
  expect((error as AggregateError).message).toBe("Runtime disposal failed: Error: two; Error: one")
})
test("a listener that throws harms nobody, and the browser hears of it", async () => {
  const told = Promise.withResolvers<unknown>()
  const report = spyOn(globalThis, "reportError").mockImplementation((error) => told.resolve(error))
  const { runtime } = make()
  const watch = runtime.filesystem.watch("/none", {
    onError: () => {
      throw new Error("mine")
    },
  })
  await watch.closed
  expect(String(await told.promise)).toBe("Error: mine")
  report.mockRestore()
})
