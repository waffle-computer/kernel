import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { isRuntimeTerminal } from "../core/terminal-handle.js"
import * as audioOwner from "../browser/audio/owner.js"
import { audioSessions, mediaSessions } from "../browser/grant-handoff.js"
import { ServiceMessageType } from "../browser/display/service-protocol.js"
import * as gpu from "../browser/gpu/service.js"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import { findDirectoryProcess } from "../proc/directory.js"
import { arbiterSelection } from "../proc/directory/arbiter.js"
import { OutcomeCell, readOutcome } from "../proc/outcome.js"
import { ProcessExitKind, Signal } from "../proc/types.js"
import { createRuntimeWith, type SpawnCommandOptions } from "../runtime.js"
import {
  createInProcessDisplayWorker,
  mockDomEnvironment,
} from "./fixtures/display/mock-display.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import {
  createFakeAudioHarness,
  waitUntil,
  type FakeAudioHarness,
} from "./helpers/audio-harness.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

// A stop takes away what a program is waiting for. The program may run again at once and exit by
// itself, on another core, while the page is still inside the same stop. These tests stop the page
// there until the program has chosen its result, so the page always loses that race.

setDefaultTimeout(SUBPROCESS_TEST_MS)
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

const PROGRAM = "/waiting"
/** What the program exits with once its wait ends. */
const OWN_EXIT = 64
const READY = "R"
const HANG_CAP_MS = 10_000

/** Reports on stdout, waits for `device`, then exits by itself. */
function waitingGuest(imports: string, waiting: string): Promise<Uint8Array> {
  return compileWat(
    "waiting.wat",
    `(module
    ${imports}
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1 1)
    (data (i32.const 64) "${READY}")
    (func $ready
      (i32.store (i32.const 128) (i32.const 64))
      (i32.store (i32.const 132) (i32.const 1))
      (drop (call $write (i32.const 1) (i32.const 128) (i32.const 1) (i32.const 136))))
    (func (export "_start")
      ${waiting}
      (call $exit (i32.const ${OWN_EXIT}))))`,
  )
}

const readStdin = `(call $ready)
  (drop (call $read (i32.const 0) (i32.const 128) (i32.const 1) (i32.const 136)))`

/** Opens a media connection, then waits for a reply that never comes. */
const mediaGuest = () =>
  waitingGuest(
    `(import "runtime_media" "open" (func $open (param i32 i32) (result i32)))
    (import "runtime_media" "completions"
      (func $wait (param i32 i32 i32 i64 i32) (result i32)))`,
    `(if (call $open (i32.const 0) (i32.const 0)) (then unreachable))
    (call $ready)
    (drop (call $wait (i32.load (i32.const 0)) (i32.const 1024) (i32.const 128)
      (i64.const -1) (i32.const 4)))`,
  )

/** Waits for an open that its service has not answered. The first words are an audio request. */
const openGuest = (service: "runtime_audio" | "runtime_gpu", out: number) =>
  waitingGuest(
    `(import "${service}" "open" (func $open (param i32 i32) (result i32)))`,
    `(i32.store (i32.const 4) (i32.const 1))
    (i32.store (i32.const 8) (i32.const 48000))
    (call $ready)
    (drop (call $open (i32.const 0) (i32.const ${out})))`,
  )

/** Calls `after` as soon as the page has ended `grant`. */
function observeRevocation<Grant extends { dispose(): void }>(grant: Grant, after: () => void) {
  return Object.create(grant, {
    dispose: {
      value: () => {
        grant.dispose()
        after()
      },
    },
  }) as Grant
}

class LeaderBroker extends BrowserProcessBroker {
  /** The outcome of the command's program. */
  readonly leader = Promise.withResolvers<OutcomeCell>()
  /** Holds back the reply that tells the command its leader. */
  reply?: Promise<void>
  /** Runs right after the page has written to a command's stdin. */
  afterInput = () => {}

  override commandPipeHost(...args: Parameters<BrowserProcessBroker["commandPipeHost"]>) {
    const host = super.commandPipeHost(...args)
    const createPipe = host.createPipe.bind(host)
    host.createPipe = (...options) => {
      const [reader, writer] = createPipe(...options)
      const write = writer.tryWrite.bind(writer)
      writer.tryWrite = (buffers) => {
        const written = write(buffers)
        this.afterInput()
        return written
      }
      return [reader, writer]
    }
    return host
  }

  override async commandSpawn(...args: Parameters<BrowserProcessBroker["commandSpawn"]>) {
    const pid = await super.commandSpawn(...args)
    const outcome = findDirectoryProcess(args[0], pid)!.signals.outcome
    if (!(outcome instanceof OutcomeCell)) throw new Error("A command leader has a shared outcome")
    this.leader.resolve(outcome)
    await this.reply
    return pid
  }
}

function ended(outcome: OutcomeCell): boolean {
  return readOutcome(outcome) !== null || arbiterSelection(outcome.arbiter!) !== undefined
}

interface Wait {
  readonly options: SpawnCommandOptions
  program(): Promise<Uint8Array>
  /** Settles once the service holds the program's request. */
  reached(): Promise<void>
  /** Lets the service answer, so it can also retire. */
  release(): void
}
const answered = { reached: async () => {}, release() {} }

async function setup() {
  mockDomEnvironment(cleanups)
  let broker: LeaderBroker | undefined
  let spawnReply: Promise<void> | undefined
  let mixer!: FakeAudioHarness
  let leader: OutcomeCell | undefined
  let revocations = 0
  let inputs = 0
  /** Blocks the page, as a slow page does, until the program has a result. */
  const untilEnded = () => {
    const deadline = performance.now() + HANG_CAP_MS
    while (!ended(leader!))
      if (performance.now() > deadline) throw new Error("The program did not end")
  }
  /** Only the first one can race with the kill: the end of the process ends its grants again. */
  const afterRevocation = () => {
    revocations++
    if (revocations === 1) untilEnded()
  }
  const gpuLoading = Promise.withResolvers<void>()
  const gpuLoad = Promise.withResolvers<typeof gpu>()
  const display = createInProcessDisplayWorker({
    root: {},
    loadGpu: () => {
      gpuLoading.resolve()
      return gpuLoad.promise
    },
  })
  const post = display.worker.postMessage.bind(display.worker)
  display.worker.postMessage = (message: { readonly type: string }) => {
    post(message)
    if (message.type === ServiceMessageType.revoke) afterRevocation()
  }
  const runtime = createRuntimeWith(
    {
      filesystem: { storage: "memory" },
      workers: {
        fs: new URL("../browser/fs-worker.ts", import.meta.url),
        processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
        preview1: new URL("../browser/preview1-worker.ts", import.meta.url),
        media: new URL("../browser/media/service-worker.ts", import.meta.url),
        display: () => display.worker,
      },
      processHost: (options) => {
        broker = new LeaderBroker(options)
        broker.reply = spawnReply
        broker.afterInput = () => {
          inputs++
          untilEnded()
        }
        return broker
      },
    },
    undefined,
    {
      loadAudio: async () => ({
        ...audioOwner,
        createAudioOwner: (owned) => {
          mixer = createFakeAudioHarness({ ...owned, detachTimeoutMs: SUBPROCESS_TEST_MS })
          return mixer.owner
        },
      }),
    },
  )
  cleanups.push(() => runtime.dispose())

  const media = async () => {
    const service = await runtime.media()
    const session = service.createMediaSession()
    const mint = mediaSessions.resolve(session, service)
    const observed = mediaSessions.publish(session, service, () =>
      observeRevocation(mint()!, afterRevocation),
    )
    return { ...answered, session, options: { media: observed }, program: mediaGuest }
  }
  const audio = async (): Promise<Wait> => {
    const service = await runtime.audio()
    const session = service.createAudioSession({ playback: true })
    const mint = audioSessions.resolve(session, service)
    const observed = audioSessions.publish(session, service, () =>
      observeRevocation(mint()!, afterRevocation),
    )
    mixer.setHoldWorkletReplies(true)
    return {
      options: { audio: observed },
      program: () => openGuest("runtime_audio", 32),
      reached: () => waitUntil(() => mixer.pendingWorkletReplyCount() > 0, SUBPROCESS_TEST_MS),
      release() {
        mixer.setHoldWorkletReplies(false)
        while (mixer.flushNextWorkletReply());
      },
    }
  }
  const graphics = async (): Promise<Wait> => ({
    options: { graphics: (await runtime.display()).createGraphicsSession(() => {}) },
    program: () => openGuest("runtime_gpu", 0),
    reached: () => gpuLoading.promise,
    release: () => gpuLoad.resolve(gpu),
  })
  const stdin = async (): Promise<Wait> => ({
    ...answered,
    options: { stdin: new ReadableStream<Uint8Array>({ cancel: afterRevocation }) },
    program: () => waitingGuest("", readStdin),
  })

  /** Starts the program and settles once it has reported that it is about to wait. */
  const start = async (program: Promise<Uint8Array>, options: SpawnCommandOptions) => {
    await runtime.filesystem.writeFile(PROGRAM, await program, { mode: 0o755 })
    const { terminal } = options
    const ready = Promise.withResolvers<void>()
    const stdout = { onChunk: () => void ready.resolve() }
    const command = runtime.spawn(PROGRAM, [], terminal ? options : { ...options, stdout })
    if (isRuntimeTerminal(terminal)) {
      const output = terminal.output.getReader()
      void output.read().then(() => ready.resolve())
    }
    const early = command.result.then((result) => {
      throw new Error(`The program ended before it waited: ${JSON.stringify(result.exit)}`)
    })
    early.catch(() => {})
    await Promise.race([ready.promise, early])
    leader = await broker!.leader.promise
    return command
  }
  return {
    runtime,
    media,
    audio,
    graphics,
    stdin,
    start,
    untilEnded,
    ended: () => ended(leader!),
    /** Starts a terminal command that learns its program only after `release`. */
    async startUnanswered(program: Promise<Uint8Array>, options: SpawnCommandOptions) {
      const reply = Promise.withResolvers<void>()
      spawnReply = reply.promise
      const terminal = runtime.openTerminal()
      cleanups.push(() => terminal.close())
      const command = await start(program, { ...options, terminal })
      return { command, terminal, release: reply.resolve }
    },
    revocations: () => revocations,
    inputs: () => inputs,
  }
}

const killed = { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL }
const exitedAlone = { kind: ProcessExitKind.EXITED, code: OWN_EXIT }

const names = ["media", "audio", "graphics", "stdin"] as const

test.each(names)(
  "a killed program is signaled, however fast it notices the end of its %s",
  async (name) => {
    const page = await setup()
    const wait = await page[name]()
    const command = await page.start(wait.program(), wait.options)
    await wait.reached()
    const killing = command.kill()
    wait.release()
    expect((await killing).exit).toMatchObject(killed)
    expect(page.revocations()).toBeGreaterThan(0)
  },
)

test("a program that exits just before the kill keeps its own status", async () => {
  const page = await setup()
  const { program, options, session } = await page.media()
  const command = await page.start(program(), options)
  session.dispose()
  page.untilEnded()
  expect((await command.kill()).exit).toMatchObject(exitedAlone)
})

test("a kill before a terminal command knows its program still wins over that program", async () => {
  const page = await setup()
  const { program, options } = await page.media()
  const { command, release } = await page.startUnanswered(program(), options)
  const killing = command.kill()
  release()
  expect((await killing).exit).toMatchObject(killed)
  expect(page.revocations()).toBeGreaterThan(0)
})

test("a terminal command killed before it knows its program never writes its buffered input", async () => {
  const page = await setup()
  const { command, release } = await page.startUnanswered(waitingGuest("", readStdin), {
    stdin: new Uint8Array([1]),
  })
  const killing = command.kill()
  release()
  expect((await killing).exit).toMatchObject(killed)
  expect(page.inputs()).toBe(0)
})

test("closing the terminal after such a kill does not hang the program up first", async () => {
  const page = await setup()
  const { program, options } = await page.media()
  const { command, terminal, release } = await page.startUnanswered(program(), options)
  const killing = command.kill()
  terminal.close()
  await waitUntil(page.ended, SUBPROCESS_TEST_MS)
  release()
  expect((await killing).exit).toMatchObject(killed)
})

test("ending the session after such a kill does not let the program exit first", async () => {
  const page = await setup()
  const { program, options, session } = await page.media()
  const { command, release } = await page.startUnanswered(program(), options)
  await command.signal(Signal.SIGKILL)
  session.dispose()
  page.untilEnded()
  release()
  expect((await command.result).exit).toMatchObject(killed)
})
