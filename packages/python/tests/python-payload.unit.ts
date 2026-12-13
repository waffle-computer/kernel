import assert from "node:assert/strict"
import { sampleArchive } from "./stdlib-fixture.ts"
import { sha256 } from "../scripts/python-source.ts"
import { randomBytes } from "node:crypto"
import { test, type TestContext } from "node:test"
type Entry =
  | { kind: "file" | "symlink"; ino: number; mtime: number; target?: string }
  | { kind: "dir"; ino: number; mtime: number; children: Map<string, Entry> }
type WriteFileMode = boolean | { exclusive?: boolean }
import { createPythonPayload, type PythonStdlib } from "../src/python-payload.ts"

const wasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
const encode = (text: string) => new TextEncoder().encode(text)
const { archive, descriptor, files: members } = sampleArchive()
const data = new Map(
  Array.from(members, (file) => ["/" + file.path, new Uint8Array(file.bytes)] as const),
)
const directory = (): Entry => ({ kind: "dir", ino: 1, mtime: 0, children: new Map() })
const regular: Entry = { kind: "file", ino: 1, mtime: 0 }

function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function message(error: unknown): string {
  if (error instanceof AggregateError) return error.message + error.errors.map(message).join(" ")
  return error instanceof Error ? error.message : String(error)
}

function fixture(context: TestContext) {
  const files = new Map<string, Uint8Array>()
  const entries = new Map<string, Entry>()
  const fetched: string[] = []
  const calls: string[] = []
  const removed: string[] = []
  entries.set("/Lib", directory())
  entries.set("/cross-build", directory())
  let removeError = false
  let lookupError = false
  let fetchHook: (url: string, init?: RequestInit) => Promise<Response | void> = async () => {}
  let writeHook: (path: string) => Promise<void> = async () => {}
  let drainHook = async () => {}
  const runtime = {
    disposed: false,
    filesystem: {
      async lookup(path: string): Promise<Entry | undefined> {
        calls.push(`lookup:${path}`)
        if (lookupError && path === "/Lib") throw new Error("lookup unavailable")
        if (files.has(path)) return regular
        const entry = entries.get(path)
        if (entry?.kind !== "dir") return entry
        const children = new Map<string, Entry>()
        for (const [key, value] of entries)
          if (key.slice(0, key.lastIndexOf("/")) === path)
            children.set(key.slice(path.length + 1), value)
        for (const key of files.keys())
          if (key.slice(0, key.lastIndexOf("/")) === path)
            children.set(key.slice(path.length + 1), regular)
        return { ...entry, children }
      },
      async readFile(path: string, options: { maxBytes?: number; signal?: AbortSignal }) {
        calls.push("read:" + path)
        options.signal?.throwIfAborted()
        const file = files.get(path)
        if (file && file.length > (options.maxBytes ?? 0))
          throw Object.assign(new Error("large"), { name: "FileSizeLimitError" })
        return file
      },
      async mkdirp(path: string) {
        calls.push("mkdir:" + path)
        entries.set(path, directory())
      },
      async writeFile(path: string, bytes: string | Uint8Array, mode: WriteFileMode = false) {
        calls.push(`write:${path}`)
        assert.ok(typeof mode === "object" && mode.exclusive)
        assert.ok(bytes instanceof Uint8Array && bytes.length === bytes.buffer.byteLength)
        await writeHook(path)
        if (files.has(path) || entries.has(path)) throw new Error(`EEXIST: ${path}`)
        files.set(path, typeof bytes === "string" ? encode(bytes) : bytes.slice())
      },
      async remove(path: string, { ifContent }: { ifContent: Uint8Array }) {
        calls.push(`remove:${path}`)
        if (removeError && path === "/Lib/os.py") throw new Error("remove unavailable")
        const current = files.get(path)
        if (!current || !Buffer.from(current).equals(ifContent)) return false
        removed.push(path)
        return files.delete(path)
      },
      async drain() {
        calls.push("drain")
        await drainHook()
      },
    },
  }
  const previous = globalThis.fetch
  const fetchMock = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      fetched.push(url)
      const response = await fetchHook(url, init)
      if (response) return response
      return new Response(new Uint8Array(archive))
    },
    { preconnect() {} },
  )
  globalThis.fetch = fetchMock
  const payload = createPythonPayload(runtime, descriptor, {
    archiveUrl: "https://assets.test/python-stdlib.tgz",
  })
  context.after(async () => {
    try {
      await payload.dispose()
    } finally {
      globalThis.fetch = previous
    }
  })
  return {
    runtime,
    files,
    entries,
    fetched,
    calls,
    removed,
    payload,
    failCleanup(lookup: boolean, remove: boolean) {
      lookupError = lookup
      removeError = remove
    },
    fetch(hook: typeof fetchHook) {
      fetchHook = hook
    },
    write(hook: typeof writeHook) {
      writeHook = hook
    },
    drain(hook: typeof drainHook) {
      drainHook = hook
    },
  }
}

test("Python payload is quiet until use, shares first use, and drains before returning raw bytes", async (context) => {
  const state = fixture(context)
  assert.equal(state.calls.length + state.fetched.length, 0)
  const draining = deferred()
  const entered = deferred()
  state.drain(async () => {
    entered.resolve()
    await draining.promise
  })
  let resolved = false
  let loads = 0
  const source = async () => {
    loads++
    return wasm
  }
  const first = state.payload.load(source)
  assert.equal(state.payload.load(source), first)
  void first.then(() => {
    resolved = true
  })
  await entered.promise
  assert.equal(resolved, false)
  assert.equal(state.files.size, data.size)
  draining.resolve()
  assert.equal(await first, wasm)
  assert.equal(loads, 1)
  assert.equal(state.fetched.length, 1)
  assert.equal(state.files.get("/Lib/empty.py")?.length, 0)
})

test("identical borrowed files and modified files survive disposal, created unchanged files do not", async (context) => {
  const state = fixture(context)
  state.files.set("/Lib/os.py", data.get("/Lib/os.py")!)
  await state.payload.load(async () => wasm)
  state.files.set("/Lib/empty.py", encode("caller edit"))
  state.files.set("/Lib/__pycache__/caller.pyc", encode("caller cache"))
  const first = state.payload.dispose()
  assert.equal(state.payload.dispose(), first)
  await first
  assert.deepEqual(Array.from(state.files.keys()).sort(), [
    "/Lib/__pycache__/caller.pyc",
    "/Lib/empty.py",
    "/Lib/os.py",
  ])
  assert.equal(state.removed.length, data.size - 2)
  assert.ok(state.entries.has("/Lib"))
  await assert.rejects(
    state.payload.load(async () => wasm),
    /disposed/,
  )
})

for (const kind of ["foreign file", "directory", "symlink", "parent file", "parent symlink"]) {
  test(`payload rejects a ${kind} without overwriting it`, async (context) => {
    const state = fixture(context)
    if (kind === "foreign file") state.files.set("/Lib/os.py", encode("foreign"))
    if (kind === "directory")
      state.entries.set("/Lib/os.py", { kind: "dir", ino: 2, mtime: 0, children: new Map() })
    if (kind === "symlink")
      state.entries.set("/Lib/os.py", { kind: "symlink", ino: 2, mtime: 0, target: "/foreign" })
    if (kind === "parent file") state.files.set("/Lib", encode("foreign"))
    if (kind === "parent symlink")
      state.entries.set("/Lib", { kind: "symlink", ino: 2, mtime: 0, target: "/foreign" })
    const before = Array.from(state.files)
    await assert.rejects(
      state.payload.load(async () => wasm),
      /collision/,
    )
    assert.deepEqual(Array.from(state.files), before)
    assert.equal(state.removed.includes("/Lib/os.py"), false)
  })
}

test("only the two mount roots need lookup on an empty tree", async (context) => {
  const state = fixture(context)
  await state.payload.load(async () => wasm)
  assert.deepEqual(
    state.calls.filter((key) => key.startsWith("lookup:")),
    ["lookup:/Lib", "lookup:/cross-build"],
  )
  assert.equal(state.calls.length, 2 + 3 + data.size + 1)
})

test("unsafe descriptor counts or identity are rejected before I/O", (context) => {
  const state = fixture(context)
  for (const override of [
    { cpython: "bad" },
    { argv0: "python" },
    { compressedBytes: Infinity },
    { payloadFiles: -1 },
    { tarBytes: Number.MAX_SAFE_INTEGER + 1 },
    { payloadBytes: 1.5 },
  ])
    assert.throws(() => createPythonPayload(state.runtime, { ...descriptor, ...override }))
  assert.deepEqual(state.calls, [])
})

test("archive response failures, truncation and digest mismatch abort the interpreter before mutation", async (context) => {
  const state = fixture(context)
  for (const response of [
    new Response(null, { status: 404 }),
    new Response(new Uint8Array(archive.subarray(1))),
    new Response(new Uint8Array(archive.length)),
  ]) {
    state.fetch(async () => response)
    const pending = Promise.withResolvers<Uint8Array>()
    const signals: AbortSignal[] = []
    const source = (signal: AbortSignal) => {
      signals.push(signal)
      signal.addEventListener("abort", () => pending.reject(signal.reason))
      return pending.promise
    }
    await assert.rejects(state.payload.load(source), /fetch failed|byte count mismatch|SHA-256/)
    assert.ok(signals[0]?.aborted)
    assert.equal(state.calls.length, 0)
  }
  state.fetch(async () => {})
  await state.payload.load(async () => wasm)
})

test("supplied shared views are snapshotted before hashing and inflation", async (context) => {
  const state = fixture(context)
  const bytes = new Uint8Array(new SharedArrayBuffer(archive.length + 10), 5, archive.length)
  bytes.set(archive)
  const payload = createPythonPayload(state.runtime, descriptor, { archive: bytes })
  const loading = payload.load(async () => wasm)
  bytes.fill(0)
  await loading
  assert.equal(state.files.size, data.size)
  await payload.dispose()
  const short = createPythonPayload(state.runtime, descriptor, {
    archive: async () => bytes.subarray(1),
  })
  await assert.rejects(
    short.load(async () => wasm),
    /byte count/,
  )
})

test("gzip completion, trailer and exact counts precede every filesystem call", async (context) => {
  const state = fixture(context)
  const broken = Buffer.from(archive)
  broken[broken.length - 8] = broken[broken.length - 8]! ^ 1
  const invalid: [Uint8Array, Partial<PythonStdlib>][] = [
    [archive, { tarBytes: descriptor.tarBytes - 1 }],
    [archive, { tarBytes: descriptor.tarBytes + 1 }],
    [archive, { payloadFiles: descriptor.payloadFiles - 1 }],
    [archive, { payloadBytes: descriptor.payloadBytes + 1 }],
    [broken, {}],
    [archive.subarray(0, -4), {}],
  ]
  for (const [bytes, override] of invalid) {
    const payload = createPythonPayload(
      state.runtime,
      { ...descriptor, ...override, sha256: sha256(bytes), compressedBytes: bytes.length },
      { archive: bytes },
    )
    await assert.rejects(payload.load(async () => wasm))
    assert.deepEqual(state.calls, [])
  }
})

test("large writes respect backpressure and settle on early tar errors", async (context) => {
  const state = fixture(context)
  const large = sampleArchive({ "Lib/data": randomBytes(1024 * 1024) })
  const bad = createPythonPayload(
    state.runtime,
    { ...large.descriptor, payloadBytes: 1 },
    { archive: large.archive },
  )
  await assert.rejects(
    bad.load(async () => wasm),
    /Excess Python payload/,
  )
  assert.deepEqual(state.calls, [])
  const valid = createPythonPayload(state.runtime, large.descriptor, {
    archive: async () => large.archive,
  })
  await valid.load(async () => wasm)
  assert.equal(state.files.get("/Lib/data")?.length, 1024 * 1024)
  await valid.dispose()
})

test("replacing an ancestor prevents even conditional removal through it", async (context) => {
  const state = fixture(context)
  await state.payload.load(async () => wasm)
  state.entries.set("/Lib", { kind: "symlink", ino: 2, mtime: 0 })
  await state.payload.dispose()
  assert.ok(state.files.has("/Lib/os.py"))
  assert.ok(!state.calls.some((call) => call.startsWith("remove:/Lib/")))
})

test("transient cleanup errors retain only unresolved files for retry", async (context) => {
  const state = fixture(context)
  await state.payload.load(async () => wasm)
  state.failCleanup(true, false)
  await assert.rejects(state.payload.dispose(), /cleanup/)
  assert.equal(state.files.size, 2)
  state.failCleanup(false, true)
  await assert.rejects(state.payload.dispose(), /cleanup/)
  assert.deepEqual(Array.from(state.files.keys()), ["/Lib/os.py"])
  state.failCleanup(false, false)
  await state.payload.dispose()
  assert.equal(state.files.size, 0)
})

test("exclusive-create race preserves the winner and rolls back earlier created files", async (context) => {
  const state = fixture(context)
  let writes = 0
  let winner = ""
  state.write(async (path) => {
    if (++writes !== 2) return
    winner = path
    state.files.set(path, encode("concurrent owner"))
  })
  await assert.rejects(
    state.payload.load(async () => wasm),
    /EEXIST/,
  )
  assert.deepEqual(Array.from(state.files), [[winner, encode("concurrent owner")]])
  assert.equal(state.removed.length, data.size - 1)
})

test("drain failure rolls back only unchanged attempt files and retries", async (context) => {
  const state = fixture(context)
  state.files.set("/Lib/os.py", data.get("/Lib/os.py")!)
  let drains = 0
  state.drain(async () => {
    if (++drains === 1) throw new Error("disk failure")
  })
  await assert.rejects(
    state.payload.load(async () => wasm),
    /disk failure/,
  )
  assert.deepEqual(Array.from(state.files.keys()), ["/Lib/os.py"])
  await state.payload.load(async () => wasm)
  assert.equal(state.files.size, data.size)
})

test("interpreter failure joins payload loading and rolls back its files", async (context) => {
  const state = fixture(context)
  await assert.rejects(
    state.payload.load(async () => {
      throw new Error("interpreter unavailable")
    }),
    /interpreter unavailable/,
  )
  assert.equal(state.files.size, 0)
  assert.equal(state.calls.length, 0)
  await state.payload.load(async () => wasm)
})

test("declared archive bytes stop an oversized stream before its remaining body", async (context) => {
  const state = fixture(context)
  let pulls = 0
  let cancelled = 0
  state.fetch(async () => {
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++
            controller.enqueue(new Uint8Array(pulls === 1 ? archive.length + 1 : 4096))
            if (pulls === 2) controller.close()
          },
          cancel() {
            cancelled++
          },
        },
        { highWaterMark: 0 },
      ),
    )
  })
  await assert.rejects(
    state.payload.load(async () => wasm),
    (error) => message(error).includes("byte count mismatch"),
  )
  assert.equal(pulls, 1)
  assert.equal(cancelled, 1)
  assert.equal(state.calls.length, 0)
  state.fetch(async () => {})
  await state.payload.load(async () => wasm)
  assert.equal(state.files.size, data.size)
})

test("valid binary chunks use only their views and never collect a whole response", async (context) => {
  const state = fixture(context)
  const expected = archive
  const backing = new Uint8Array(1024 * 1024).fill(99)
  const view = backing.subarray(100, 103)
  let offset = 0
  state.fetch(async () => {
    const response = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = expected.subarray(offset, offset + view.length)
            view.set(chunk)
            controller.enqueue(view.subarray(0, chunk.length))
            offset += chunk.length
            if (offset === expected.length) controller.close()
          },
        },
        { highWaterMark: 0 },
      ),
    )
    response.arrayBuffer = async () => {
      throw new Error("whole-response collection is forbidden")
    }
    return response
  })
  await state.payload.load(async () => wasm)
  backing.fill(0)
  assert.deepEqual(state.files.get("/Lib/os.py"), data.get("/Lib/os.py"))
  assert.equal(state.files.get("/Lib/os.py")?.buffer.byteLength, data.get("/Lib/os.py")!.length)
})

test("disposal aborts a pending body and joins its cancellation cleanup", async (context) => {
  const state = fixture(context)
  const reading = deferred()
  const cancelling = deferred()
  const release = deferred()
  state.fetch(async () => {
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull() {
            reading.resolve()
          },
          async cancel() {
            cancelling.resolve()
            await release.promise
          },
        },
        { highWaterMark: 0 },
      ),
    )
  })
  const loading = assert.rejects(
    state.payload.load(async () => wasm),
    /disposed/,
  )
  await reading.promise
  let disposed = false
  const disposal = state.payload.dispose().then(() => {
    disposed = true
  })
  try {
    await cancelling.promise
    assert.equal(disposed, false)
    assert.equal(state.calls.length, 0)
  } finally {
    release.resolve()
    await Promise.all([loading, disposal])
  }
})

test("a body cleanup failure retains the primary mismatch before retry", async (context) => {
  const state = fixture(context)
  const cleanup = new Error("body cleanup failed")
  state.fetch(async () => {
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            controller.enqueue(new Uint8Array(archive.length + 1))
          },
          cancel() {
            throw cleanup
          },
        },
        { highWaterMark: 0 },
      ),
    )
  })
  await assert.rejects(
    state.payload.load(async () => wasm),
    (error) => {
      assert.ok(error instanceof AggregateError)
      assert.match(message(error.errors[0]), /byte count mismatch/)
      assert.equal(error.errors[1], cleanup)
      return true
    },
  )
  assert.equal(state.files.size, 0)
  state.fetch(async () => {})
  await state.payload.load(async () => wasm)
})

test("a synchronous interpreter failure stays primary and is retryable", async (context) => {
  const state = fixture(context)
  const primary = new Error("synchronous source failure")
  await assert.rejects(
    state.payload.load(() => {
      throw primary
    }),
    (error) => error === primary,
  )
  assert.equal(state.calls.length + state.fetched.length, 0)
  await state.payload.load(async () => wasm)
})

test("an asynchronous interpreter failure cancels a pending payload body", async (context) => {
  const state = fixture(context)
  const reading = deferred()
  const primary = new Error("interpreter failed during payload fetch")
  let cancelled = 0
  state.fetch(async () => {
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull() {
            reading.resolve()
          },
          cancel() {
            cancelled++
          },
        },
        { highWaterMark: 0 },
      ),
    )
  })
  await assert.rejects(
    state.payload.load(async () => {
      await reading.promise
      throw primary
    }),
    (error) => error === primary,
  )
  assert.equal(cancelled, 1)
  assert.equal(state.calls.length, 0)
})

test("cumulative streamed length is checked before copying an excess chunk", async (context) => {
  const state = fixture(context)
  let pulls = 0
  let cancelled = 0
  state.fetch(async () => {
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++
            controller.enqueue(pulls === 1 ? archive : Uint8Array.of(1))
          },
          cancel() {
            cancelled++
          },
        },
        { highWaterMark: 0 },
      ),
    )
  })
  await assert.rejects(
    state.payload.load(async () => wasm),
    /byte count mismatch/,
  )
  assert.equal(pulls, 2)
  assert.equal(cancelled, 1)
  assert.equal(state.calls.length, 0)
})

test("original preparation failure and cleanup failure are both reported", async (context) => {
  const state = fixture(context)
  let drains = 0
  state.drain(async () => {
    throw new Error(++drains === 1 ? "prepare failure" : "cleanup failure")
  })
  await assert.rejects(
    state.payload.load(async () => wasm),
    (error) =>
      message(error).includes("prepare failure") && message(error).includes("cleanup failure"),
  )
  state.drain(async () => {})
})

test("disposal during fetch joins both sources and prevents all later writes", async (context) => {
  const state = fixture(context)
  const entered = deferred()
  const resume = deferred()
  const interpreter = deferred()
  state.fetch(async () => {
    entered.resolve()
    await resume.promise
  })
  const loading = state.payload.load(async () => {
    await interpreter.promise
    return wasm
  })
  const rejected = assert.rejects(loading, (error) => message(error).includes("disposed"))
  await entered.promise
  const disposal = state.payload.dispose()
  let disposed = false
  void disposal.then(() => {
    disposed = true
  })
  resume.resolve()
  await Promise.resolve()
  assert.equal(disposed, false)
  interpreter.resolve()
  await Promise.all([disposal, rejected])
  assert.equal(state.calls.length, 0)
})

async function pausedPreparation(context: TestContext, phase: "write" | "drain") {
  const state = fixture(context)
  const entered = deferred()
  const resume = deferred()
  state[phase](async () => {
    entered.resolve()
    await resume.promise
  })
  const rejected = assert.rejects(
    state.payload.load(async () => wasm),
    /disposed/,
  )
  await entered.promise
  return { state, resume: resume.resolve, rejected }
}

test("disposal joins an admitted write and removes it before resolving", async (context) => {
  const { state, resume, rejected } = await pausedPreparation(context, "write")
  const disposal = state.payload.dispose()
  resume()
  await Promise.all([disposal, rejected])
  assert.equal(state.files.size, 0)
  assert.equal(state.calls.filter((call) => call.startsWith("write:")).length, data.size)
})

test("runtime disposal stops pending preparation and prevents cleanup filesystem calls", async (context) => {
  const { state, resume, rejected } = await pausedPreparation(context, "drain")
  state.runtime.disposed = true
  const count = state.calls.length
  resume()
  await rejected
  await state.payload.dispose()
  assert.equal(state.calls.length, count)
})

test("disposal before first use is quiet and prevents a later source load", async (context) => {
  const state = fixture(context)
  await state.payload.dispose()
  await assert.rejects(
    state.payload.load(async () => wasm),
    /disposed/,
  )
  assert.equal(state.calls.length + state.fetched.length, 0)
})

test("rollback preserves a file edited after population and unrelated caller files", async (context) => {
  const state = fixture(context)
  let drains = 0
  state.drain(async () => {
    if (++drains !== 1) return
    state.files.set("/Lib/os.py", encode("caller edit"))
    state.files.set("/Lib/caller.py", encode("caller file"))
    throw new Error("drain failed")
  })
  await assert.rejects(
    state.payload.load(async () => wasm),
    /drain failed/,
  )
  assert.deepEqual(Array.from(state.files), [
    ["/Lib/os.py", encode("caller edit")],
    ["/Lib/caller.py", encode("caller file")],
  ])
  assert.equal(state.removed.includes("/Lib/os.py"), false)
})

for (const kind of ["dir", "symlink"]) {
  test(`disposal preserves an owned file replaced with a ${kind}`, async (context) => {
    const state = fixture(context)
    await state.payload.load(async () => wasm)
    state.files.delete("/Lib/os.py")
    const replacement: Entry =
      kind === "dir"
        ? { kind: "dir", ino: 3, mtime: 0, children: new Map() }
        : { kind: "symlink", ino: 3, mtime: 0, target: "/foreign" }
    state.entries.set("/Lib/os.py", replacement)
    await state.payload.dispose()
    assert.equal(state.entries.get("/Lib/os.py"), replacement)
    assert.equal(state.removed.includes("/Lib/os.py"), false)
  })
}

test("aborting a pending gzip write settles both pumps and releases both locks", async () => {
  const { inflate } = await import("../src/archive.ts")
  const { Preparation } = await import("../src/preparation.ts")
  const attempt = new Preparation()
  const stream = new DecompressionStream("gzip")
  const large = sampleArchive({ "Lib/data": randomBytes(1024 * 1024) })
  const running = inflate(new Uint8Array(large.archive), large.descriptor, attempt, stream)
  assert.ok(stream.writable.locked && stream.readable.locked)
  attempt.stop(new Error("interrupted"))
  await assert.rejects(running, /interrupted/)
  assert.ok(!stream.writable.locked && !stream.readable.locked)
})

test("a larger existing file at an empty member is a collision", async (context) => {
  const state = fixture(context)
  state.files.set("/Lib/empty.py", encode("existing"))
  await assert.rejects(
    state.payload.load(async () => wasm),
    /collision/,
  )
  assert.equal(state.files.size, 1)
})

test("a sibling failure joins late exclusive writes before rollback", async (context) => {
  const state = fixture(context)
  const release = deferred()
  const stopped = deferred()
  state.write(async (path) => {
    if (path === "/Lib/os.py") throw new Error("write refused")
    await release.promise
  })
  const loading = state.payload.load(async (signal) => {
    signal.addEventListener("abort", stopped.resolve)
    return wasm
  })
  await stopped.promise
  assert.deepEqual(state.removed, [])
  release.resolve()
  await assert.rejects(loading, /write refused/)
  assert.equal(state.removed.length, data.size - 1)
  assert.equal(state.files.size, 0)
})
