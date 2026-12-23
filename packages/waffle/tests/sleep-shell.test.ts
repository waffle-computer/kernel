import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { trustedLaunchers } from "../browser/command-owner.js"
import { NetConnectError, type NetworkEgress } from "../browser/net/outbound.js"
import { RuntimeService, serviceWorkerSource } from "../browser/worker/source.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { launchRoom, preview1Launch } from "../programs/preview1.js"
import {
  createRuntime,
  type GuestLauncher,
  type PreparedReceipt,
  type Runtime,
} from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SLEPT, SleepObserver, sleepPlatform, WOKE } from "./sleep-observer.js"

useGlobalWorkerRestore(afterEach)

// Bash and dash linked with waffle-idle-sleep.o and prepared by this checkout's Wafflify. Each
// program sits beside the derivation stageProgram returned for it.
const shells = process.env.WAFFLE_SLEEP_SHELLS
const BASH = "/bin/bash"
const DASH = "/bin/dash"
const PROMPT = "ready> "
const PEER = { host: "198.51.100.7", port: 7000 } as const
const OPEN = `exec 3<>/dev/tcp/${PEER.host}/${PEER.port}; read -r line <&3`
const SLEEP_CYCLE = SLEPT.concat(WOKE)
const DENIED = ': </dev/tcp/203.0.113.9/7000 || echo "denied=$((2 + 3))"'
const PIPELINE = '{ echo 19; echo 23; } | { read a; read b; echo "product=$((a * b))"; }'
const encoder = new TextEncoder()

/** Greets each permitted connection, then echoes what the guest writes. */
function greetingEgress(connects: string[]): NetworkEgress {
  return {
    connect: async ({ host, port }) => {
      connects.push(`${host}:${port}`)
      if (host !== PEER.host) throw new NetConnectError("EACCES", "refused by policy")
      const echo = new TransformStream<Uint8Array, Uint8Array>()
      const greeting = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("hello\n"))
          controller.close()
        },
      })
      const readable = new ReadableStream<Uint8Array>({
        async start(controller) {
          for await (const chunk of greeting) controller.enqueue(chunk)
          for await (const chunk of echo.readable) controller.enqueue(chunk)
          controller.close()
        },
      })
      return {
        remote: { address: host, port, family: "IPv4" },
        readable,
        writable: echo.writable,
      }
    },
  }
}

async function shellProgram(path: string) {
  const file = join(shells!, path.slice(path.lastIndexOf("/") + 1))
  const { operations } = await Bun.file(`${file}.derivation.json`).json()
  const prepared: PreparedReceipt = operations.at(-1).receipt
  return { path, source: () => Bun.file(`${file}.wasm`).bytes(), prepared }
}

async function install(runtime: Runtime, path: string): Promise<void> {
  const program = await shellProgram(path)
  await installPrograms(runtime, [defineProgramPackage({ name: path, programs: [program] })])
}

/**
 * An embedder that sets an egress policy also receives the process service, and with it every
 * shared buffer sleep retires. This launcher sets the policy and keeps the service private.
 */
async function installWithEgress(
  runtime: Runtime,
  path: string,
  networkEgress: NetworkEgress,
): Promise<void> {
  const { source, prepared } = await shellProgram(path)
  const launcher: GuestLauncher = (context, service) => {
    const launch = () =>
      service.launchWorker(context, {
        [preview1Launch]: true,
        worker: serviceWorkerSource(RuntimeService.Preview1, undefined),
        networkEgress,
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
        },
      })
    try {
      return launch()
    } catch (error) {
      // As the built-in launcher does: a program that can sleep first waits for its reservation.
      const room = launchRoom.get(error as object)
      if (!room) throw error
      return room.settled.then(launch)
    }
  }
  trustedLaunchers.add(launcher)
  runtime.registerAdapter(path, launcher)
  runtime.registerProgram(path, { adapter: path, source, prepared })
  await runtime.filesystem.writeFile(path, await source(), { mode: 0o755 })
}

/** Type at an interactive shell. Output is only matched past what earlier calls consumed. */
class Session {
  private text = ""
  private cursor = 0
  private readonly terminal
  private readonly reader
  private readonly command
  private sleeps = 0

  constructor(
    runtime: Runtime,
    path: string,
    args: readonly string[],
    private readonly probe: SleepObserver,
  ) {
    const terminal = runtime.openTerminal()
    this.terminal = terminal
    this.reader = terminal.output.getReader()
    const env = { PS1: PROMPT, TERM: "dumb", PATH: "/bin" }
    this.command = runtime.spawn(path, Array.from(args), { terminal, env })
  }

  private async read(marker: string): Promise<void> {
    const decoder = new TextDecoder()
    for (;;) {
      const at = this.text.indexOf(marker, this.cursor)
      if (at >= 0) {
        this.cursor = at + marker.length
        return
      }
      const { done, value } = await this.reader.read()
      if (done) throw new Error("terminal closed")
      this.text += decoder.decode(value, { stream: true })
    }
  }

  async until(marker: string): Promise<void> {
    try {
      await bounded(this.read(marker), 30_000, marker)
    } catch (cause) {
      const seen = JSON.stringify(this.text.slice(-400))
      throw new Error(`Waiting for ${marker} after ${seen}: ${this.probe.trace.join(", ")}`, {
        cause,
      })
    }
  }

  type(line: string): void {
    const input = encoder.encode(`${line}\r`)
    expect(this.terminal.write(input)).toBe(input.length)
  }

  /** The expected text must be computed, or the terminal's echo of the line would match it. */
  async run(line: string, expected: string): Promise<void> {
    expect(line).not.toContain(expected)
    this.type(line)
    await this.until(expected)
    await this.until(PROMPT)
  }

  /** Every sleep so far committed, retired its image and woke once, and this one is still down. */
  async asleep(): Promise<void> {
    this.sleeps++
    await this.probe.settled(this.sleeps, this.command.result)
    const cycles = Array.from({ length: this.sleeps - 1 }, () => SLEEP_CYCLE).flat()
    expect(this.probe.trace).toEqual(cycles.concat(SLEPT))
  }

  /** The shell reached its idle deadline and was turned away before an image could retire. */
  async refused(earlier: number): Promise<void> {
    await this.probe.refused(earlier + 1, this.command.result)
    const cycles = Array.from({ length: this.sleeps }, () => SLEEP_CYCLE).flat()
    expect(this.probe.trace).toEqual(cycles)
  }

  async exit(code: number): Promise<void> {
    this.type(`exit $((${code} - 1 + 1))`)
    const ended = this.command.result.then(({ exit }) =>
      expect(exit).toMatchObject({ kind: ProcessExitKind.EXITED, code }),
    )
    // Bash waits for its terminal to drain before it exits, so keep reading.
    await Promise.race([ended, this.until(PROMPT).then(() => this.stayed())])
  }

  private stayed(): never {
    throw new Error(`The shell did not exit: ${JSON.stringify(this.text.slice(-400))}`)
  }
}

type Conversation = (
  start: (path: string, args: readonly string[]) => Session,
  probe: SleepObserver,
  runtime: Runtime,
) => Promise<void>

async function converse(conversation: Conversation): Promise<void> {
  await withIsolatedLedger(sleepPlatform, async () => {
    const probe = new SleepObserver()
    const runtime = createRuntime({
      sharedMemory: sleepPlatform,
      filesystem: { storage: "memory" },
    })
    try {
      const start = (path: string, args: readonly string[]) =>
        new Session(runtime, path, args, probe)
      await conversation(start, probe, runtime)
    } finally {
      probe.restore()
      await runtime.dispose()
    }
  })
}

const BASH_ARGS = ["--noprofile", "--norc", "-i"] as const

describe.skipIf(!shells)("idle shell sleep (WAFFLE_SLEEP_SHELLS)", () => {
  test("Bash sleeps at its prompt, wakes for input, runs children and sleeps again", async () => {
    await converse(async (start, _probe, runtime) => {
      await install(runtime, BASH)
      await install(runtime, DASH)
      const shell = start(BASH, BASH_ARGS)
      await shell.until(PROMPT)
      await shell.run(DENIED, "denied=5")
      await shell.run(PIPELINE, "product=437")
      await shell.asleep()
      await shell.run('echo "sum=$((19 + 23))"', "sum=42")
      await shell.asleep()
      await shell.run(PIPELINE, "product=437")
      await shell.run(`dash -c 'echo "child=$((6 * 7))"'`, "child=42")
      await shell.asleep()
      await shell.run(DENIED, "denied=5")
      await shell.exit(7)
    })
  }, 180_000)

  test("dash sleeps at its prompt, wakes for input, forks and sleeps again", async () => {
    await converse(async (start, _probe, runtime) => {
      await install(runtime, DASH)
      const shell = start(DASH, ["-i"])
      await shell.until(PROMPT)
      await shell.run(PIPELINE, "product=437")
      await shell.asleep()
      await shell.run('echo "sum=$((19 + 23))"', "sum=42")
      await shell.asleep()
      await shell.run(PIPELINE, "product=437")
      await shell.asleep()
      await shell.exit(7)
    })
  }, 180_000)

  test("Bash keeps its egress policy across sleep and stays awake while a socket is open", async () => {
    await converse(async (start, probe, runtime) => {
      const connects: string[] = []
      await installWithEgress(runtime, BASH, greetingEgress(connects))
      const shell = start(BASH, BASH_ARGS)
      await shell.until(PROMPT)
      await shell.asleep()

      await shell.run(`${OPEN}; exec 3<&-; echo "first=\${line^^}"`, "first=HELLO")
      await shell.asleep()
      await shell.run(DENIED, "denied=5")
      await shell.asleep()

      let refusals = probe.refusals()
      await shell.run(`${OPEN}; echo "open=\${#line}"`, "open=5")
      await shell.refused(refusals)
      refusals = probe.refusals()
      await shell.run('echo ping >&3; read -r line <&3; echo "reply=${line^^}"', "reply=PING")
      await shell.refused(refusals)

      await shell.run('exec 3<&-; echo "closed=$((3 * 3))"', "closed=9")
      await shell.asleep()
      await shell.run(`${OPEN}; exec 3<&-; echo "last=\${line^^}"`, "last=HELLO")
      await shell.exit(7)
      const peer = `${PEER.host}:${PEER.port}`
      expect(connects).toEqual([peer, "203.0.113.9:7000", peer, peer])
    })
  }, 240_000)

  test("dash hands its egress policy to children after a sleep", async () => {
    await converse(async (start, _probe, runtime) => {
      const connects: string[] = []
      await install(runtime, BASH)
      await installWithEgress(runtime, DASH, greetingEgress(connects))
      const shell = start(DASH, ["-i"])
      await shell.until(PROMPT)
      await shell.asleep()
      await shell.run(`bash -c '${OPEN}; echo "child=\${line^^}"'`, "child=HELLO")
      await shell.asleep()
      await shell.exit(7)
      expect(connects).toEqual([`${PEER.host}:${PEER.port}`])
    })
  }, 180_000)

  test("dash stays awake while it holds an inherited socket", async () => {
    await converse(async (start, probe, runtime) => {
      await installWithEgress(runtime, BASH, greetingEgress([]))
      await install(runtime, DASH)
      const shell = start(BASH, BASH_ARGS)
      await shell.until(PROMPT)
      const refusals = probe.refusals()
      await shell.run(`${OPEN}; echo "open=\${#line}"; exec dash -i`, "open=5")
      await shell.refused(refusals)
      await shell.run('exec 3<&-; echo "closed=$((3 * 3))"', "closed=9")
      await shell.asleep()
      await shell.run('echo "sum=$((19 + 23))"', "sum=42")
      await shell.exit(7)
    })
  }, 180_000)
})
