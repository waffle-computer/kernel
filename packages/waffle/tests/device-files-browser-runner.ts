import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { Page } from "playwright"
import { build } from "vite"
import { gpuPayloadLayout } from "../browser/display/generated/graphics-layout.js"
import { EAGAIN, ENODEV, ENOTSUP } from "../core/control/errno.js"
import { navigateTestPage } from "../testing/browser-navigation.js"
import { waitForPageCondition } from "../testing/page-wait.js"
import { waffle } from "../vite.js"
import type { DeviceFilesConsumer } from "./fixtures/device-files-page.js"
import { CHILD_CODE, deviceForkGuest } from "./fixtures/device-fork-guest.js"
import { hardwareGuest, playbackGuest } from "./fixtures/hardware-guest.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { GpuQualificationLifecycle, qualificationEngine } from "./gpu-browser-qualification.js"
import { DEVICES, type Device } from "./helpers/device-files.js"

// A program loads the code of a device only if it has or imports the device. This checks a real
// Vite build with `waffle()`, by what the browser asks the server for.

const Failure = { NotFound: "404", Dropped: "dropped connection" } as const
type Failure = (typeof Failure)[keyof typeof Failure]

const DEVICE_FILE = /\/(gpu|audio|media)-guest-[^/]+\.js$/
const ISOLATION = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
}
const EXITED = { kind: "exited", code: 0, status: 0 }
const HANG_CAP_MS = 60_000

/** Prints the status of `open`, waits for the end of its input, then closes what it opened. */
const holder = (namespace: "runtime_gpu" | "runtime_media") =>
  compileWat(
    `${namespace}.wat`,
    `(module
    (import "${namespace}" "open" (func $open (param i32 i32) (result i32)))
    (import "${namespace}" "close" (func $close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1 1)
    (func (export "_start") (local $status i32)
      (local.set $status (call $open (i32.const 0) (i32.const 64)))
      (i32.store (i32.const 8) (i32.sub (i32.const 0) (local.get $status)))
      (i32.store (i32.const 0) (i32.const 8))
      (i32.store (i32.const 4) (i32.const 1))
      (if (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 12)) (then unreachable))
      (if (call $read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 12)) (then unreachable))
      (if (local.get $status) (then (return)))
      (if (call $close (i32.load (i32.const 64))) (then unreachable))))`,
  )

const programs = {
  plain: await compileWat(
    "plain.wat",
    '(module (memory (export "memory") 1) (func (export "_start")))',
  ),
  gpu: await holder("runtime_gpu"),
  audio: await playbackGuest({}),
  noaudio: await playbackGuest({ status: -ENODEV }),
  media: await holder("runtime_media"),
  threaded: await hardwareGuest("", "", true),
}
type Program = keyof typeof programs
const forking = await deviceForkGuest()
/** The program that links each device and runs without a session for it. */
const absent: Record<Device, Program> = { gpu: "gpu", audio: "noaudio", media: "media" }

async function buildConsumer(root: string): Promise<Map<string, Blob>> {
  await writeFile(join(root, "index.html"), '<script type="module" src="/main.ts"></script>')
  const page = JSON.stringify(resolve(import.meta.dir, "fixtures/device-files-page.ts"))
  await writeFile(join(root, "main.ts"), `import ${page}`)
  const result = await build({
    configFile: false,
    logLevel: "silent",
    root,
    plugins: [waffle()],
    build: { write: false, target: "esnext" },
  })
  const files = new Map<string, Blob>()
  for (const output of (Array.isArray(result) ? result : [result]).flatMap((built) =>
    "output" in built ? built.output : [],
  )) {
    const contents = output.type === "chunk" ? output.code : output.source
    const type = Bun.file(output.fileName).type
    const part = typeof contents === "string" ? contents : Uint8Array.from(contents)
    files.set(`/${output.fileName}`, new Blob([part], { type }))
  }
  for (const [program, bytes] of Object.entries({ ...programs, forking: forking.bytes }))
    files.set(`/${program}.wasm`, new Blob([bytes], { type: "application/wasm" }))
  return files
}

/** Serves the build, counts the requests for device files, and fails or holds them on demand. */
class DeviceFileServer {
  failure: Failure | undefined
  /** How many device files to serve before `failure` hits one. Only that one then fails. */
  failAfter: number | undefined
  private requests: Device[] = []
  private hold:
    | { requested: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> }
    | undefined
  private readonly server: ReturnType<typeof Bun.serve>

  constructor(private readonly files: ReadonlyMap<string, Blob>) {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (request) => this.respond(new URL(request.url).pathname),
    })
  }

  get url(): string {
    return this.server.url.href
  }

  /** The device files requested since the last call. */
  taken(): Device[] {
    const taken = this.requests
    this.requests = []
    return taken
  }

  holdNext() {
    const hold = {
      requested: Promise.withResolvers<void>(),
      released: Promise.withResolvers<void>(),
    }
    this.hold = hold
    return { requested: hold.requested.promise, release: () => hold.released.resolve() }
  }

  async stop(): Promise<void> {
    this.hold?.released.resolve()
    await this.server.stop(true)
  }

  private async respond(path: string): Promise<Response> {
    const device = DEVICE_FILE.exec(path)?.[1] as Device | undefined
    if (device) {
      this.requests.push(device)
      const { hold } = this
      this.hold = undefined
      hold?.requested.resolve()
      await hold?.released.promise
      const failure = this.nextFailure()
      if (failure === Failure.NotFound)
        return new Response("Not found", { status: 404, headers: ISOLATION })
      if (failure === Failure.Dropped) return this.dropped()
    }
    const body = this.files.get(path === "/" ? "/index.html" : path)
    return new Response(body ?? "Not found", { status: body ? 200 : 404, headers: ISOLATION })
  }

  private nextFailure(): Failure | undefined {
    const { failure } = this
    if (this.failAfter === undefined) return failure
    if (this.failAfter-- > 0) return undefined
    this.failure = this.failAfter = undefined
    return failure
  }

  /** A script whose connection ends in the middle. Bun prints the error that ends it. */
  private dropped(): Response {
    const body = new ReadableStream({
      async pull(controller) {
        controller.enqueue(new TextEncoder().encode("export const partial = 1;\n"))
        await Bun.sleep(1)
        controller.error(new Error("The connection dropped"))
      },
    })
    return new Response(body, { headers: { ...ISOLATION, "Content-Type": "text/javascript" } })
  }
}

type Calls = DeviceFilesConsumer
/** Call the consumer in the page. */
function call<Name extends keyof Calls>(
  page: Page,
  method: Name,
  ...args: Parameters<Calls[Name]>
): Promise<Awaited<ReturnType<Calls[Name]>>> {
  return page.evaluate(
    ([method, args]) => {
      const { deviceFiles } = globalThis as unknown as {
        deviceFiles: Record<string, (...args: unknown[]) => unknown>
      }
      return deviceFiles[method]!(...args)
    },
    [method, args] as const,
  ) as Promise<Awaited<ReturnType<Calls[Name]>>>
}

async function withinHangCap<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not happen`)), HANG_CAP_MS)
  })
  try {
    return await Promise.race([promise, expiry])
  } finally {
    clearTimeout(timer)
  }
}

async function plainRuns(page: Page, server: DeviceFileServer): Promise<void> {
  assert.deepEqual((await call(page, "run", "plain")).exit, EXITED)
  assert.deepEqual(server.taken(), [], "an ordinary program must request no device file")
}

/** Each program loads the file of its own device and no other, with and without a session. */
async function loadsItsOwn(page: Page, server: DeviceFileServer, engine: string) {
  for (const device of DEVICES) {
    const { exit } = await call(page, "run", absent[device])
    assert.deepEqual(exit, EXITED, `${device} without a session`)
    assert.deepEqual(server.taken(), [device])
    await plainRuns(page, server)
  }
  assert.deepEqual((await call(page, "run", "audio", "audio")).exit, EXITED)
  assert.deepEqual(server.taken(), ["audio"])

  await call(page, "start", "media", "media")
  const media = await call(page, "finish", false)
  assert.deepEqual(media, { exit: EXITED, stdout: [0] }, "media must open and close")
  assert.deepEqual(server.taken(), ["media"])

  // The threads of a process each start a Worker, and each needs the files.
  assert.deepEqual((await call(page, "run", "threaded")).exit, EXITED)
  assert.deepEqual(server.taken().toSorted(), ["audio", "audio", "media", "media"])

  const gpu = await openGpu(page)
  assert.deepEqual(server.taken(), ["gpu"])
  // Only Chromium has a software GPU everywhere. Without an adapter the program sees an errno.
  if (engine === "chromium") assert.equal(gpu.errno, 0, "SwiftShader must open a GPU connection")
  else assert.ok([0, ENOTSUP].includes(gpu.errno), `GPU open returned ${gpu.errno}`)
  return gpu
}

/** Open the GPU and, while it is open, see its buffers in the page's ledger. */
async function openGpu(page: Page): Promise<{ errno: number; charged: number }> {
  const before = await call(page, "charges", gpuPayloadLayout.byteLength)
  await call(page, "start", "gpu", "gpu")
  await waitForPageCondition(
    page,
    ([length, before]) => {
      const { deviceFiles } = globalThis as unknown as { deviceFiles: DeviceFilesConsumer }
      return deviceFiles.charges(length) > before
    },
    [gpuPayloadLayout.byteLength, before] as const,
    { timeout: HANG_CAP_MS },
  )
  const charged = (await call(page, "charges", gpuPayloadLayout.byteLength)) - before
  const { exit, stdout } = await call(page, "finish", false)
  assert.deepEqual(exit, EXITED)
  assert.equal(charged, 1, "the GPU arena must be charged to the page")
  return { errno: stdout[0]!, charged }
}

async function failsCleanly(page: Page, server: DeviceFileServer): Promise<unknown[]> {
  const exits: unknown[] = []
  for (const failure of Object.values(Failure))
    for (const device of DEVICES) {
      server.failure = failure
      const { exit } = await call(page, "run", absent[device])
      const { kind, error } = exit as { kind: string; error?: string }
      assert.deepEqual([kind, error], ["start-failed", "EIO"], `${device}, ${failure}`)
      const requested = server.taken()
      assert.ok(requested.length > 0 && requested.every((name) => name === device))
      exits.push({ failure, device, exit })
      await plainRuns(page, server)
      server.failure = undefined
      assert.deepEqual((await call(page, "run", absent[device])).exit, EXITED)
      assert.deepEqual(server.taken(), [device])
    }
  return exits
}

/**
 * A fork child loads the file again. When that fails, its parent's fork must fail too, for the
 * reason the child had, and the next fork must work.
 */
async function failsOneFork(page: Page, server: DeviceFileServer): Promise<void> {
  await call(page, "installForking", "forking", forking.receipt)
  for (const [index, failure] of Object.values(Failure).entries()) {
    server.failure = failure
    server.failAfter = 1
    const { exit, stdout } = await call(page, "run", "forking")
    assert.deepEqual({ exit, stdout }, { exit: EXITED, stdout: [EAGAIN, CHILD_CODE] }, failure)
    assert.deepEqual(server.taken(), ["audio", "audio", "audio"])
    const refused = await call(page, "refusedForks")
    assert.equal(refused.length, index + 1, refused.join("\n"))
    // WebKit does not name the file. At the restore deadline the reason would be the deadline.
    assert.match(refused[index]!, /audio-guest|module script failed/)
    assert.doesNotMatch(refused[index]!, /deadline/)
    await plainRuns(page, server)
  }
}

async function killedWhileLoading(page: Page, server: DeviceFileServer): Promise<void> {
  for (const device of DEVICES) {
    const hold = server.holdNext()
    await call(page, "start", absent[device])
    await withinHangCap(hold.requested, `the ${device} request`)
    const { exit } = await withinHangCap(call(page, "finish", true), `the end of ${device}`)
    const { kind, code } = exit as { kind: string; code: number }
    assert.deepEqual([kind, code], ["signaled", 9], `${device} killed while loading`)
    hold.release()
    server.taken()
    await plainRuns(page, server)
    assert.deepEqual((await call(page, "run", absent[device])).exit, EXITED)
    assert.deepEqual(server.taken(), [device])
  }
}

async function disposedWhileLoading(page: Page, server: DeviceFileServer): Promise<void> {
  const hold = server.holdNext()
  await call(page, "start", absent.gpu)
  await withinHangCap(hold.requested, "the last request")
  await withinHangCap(call(page, "dispose"), "dispose")
  hold.release()
}

async function main(): Promise<void> {
  const runner = new GpuQualificationLifecycle()
  let server: DeviceFileServer | undefined
  try {
    await runner.init(process.env.STORAGE_SCRATCH_ROOT ?? tmpdir())
    const files = await buildConsumer(await runner.directory(runner.scratch, "consumer-"))
    server = new DeviceFileServer(files)
    const targets = process.argv.slice(2)
    for (const target of targets.length ? targets : ["chromium"]) {
      const engine = qualificationEngine(target)
      const browser = await runner.launch(engine)
      const page = await (await browser.newContext()).newPage()
      await navigateTestPage(page, server.url)
      await call(page, "install", Object.keys(programs))
      await plainRuns(page, server)
      const gpu = await loadsItsOwn(page, server, engine)
      const failures = await failsCleanly(page, server)
      await failsOneFork(page, server)
      await killedWhileLoading(page, server)
      await disposedWhileLoading(page, server)
      server.taken()
      await runner.closeBrowser(browser)
      console.log(JSON.stringify({ engine, gpu, failures }))
    }
  } finally {
    await server?.stop()
    await runner.close()
  }
}

if (import.meta.main) await main()
