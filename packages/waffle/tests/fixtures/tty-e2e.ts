import type { RuntimeTerminal } from "../../core/terminal-handle.js"
import { createRuntime, type Runtime, type WorkerSource } from "../../runtime.js"
import { TTY, TTY_SCENARIOS } from "./tty-paths.js"

export type TtyGuests = Record<string, Uint8Array<ArrayBuffer>>

export interface TtyRunOptions {
  readonly guests: TtyGuests
  readonly fsWorker: WorkerSource
  readonly processOwnerWorker?: WorkerSource
  readonly notificationWorker?: WorkerSource
  readonly preview1Worker: WorkerSource
}

export type TtyReports = Record<string, readonly number[]>

const enc = new TextEncoder()
const dec = new TextDecoder()

/**
 * A raw-mode slave that reads nothing holds its master ingress ring plus its readable queue,
 * `TTY_MASTER_INGRESS_CAP + TTY_READABLE_CAP` in `proc/tty/table.ts`. The fixture is also bundled
 * against the published package, which does not export them, so `tty-runtime.test.ts` checks
 * that this sum matches.
 */
export const TTY_INPUT_CAPACITY = 131_072
const INPUT_BLOCK_BYTES = 4096
const INPUT_BLOCK_BYTE = 97
const SENTINEL_BYTE = 33
/**
 * Ends a wait that must settle with a clear error instead of hanging the page. It stays well
 * below the Bun suite's own timeout, so a hang reports which wait it was.
 */
const HANG_CAP_MS = 10_000
/** Slack over one refusal per block that a fill may meet before it counts as no progress. */
const FILL_REFUSAL_SLACK = 4
/** Refused writes a fill may meet: a refusal waits for one acknowledgement, which frees room. */
const MAX_FILL_REFUSALS = (TTY_INPUT_CAPACITY / INPUT_BLOCK_BYTES) * FILL_REFUSAL_SLACK
/** Gives a premature `writable()` wake time to show; a slow host only keeps it pending longer. */
const PENDING_WRITABLE_WINDOW_MS = 50

async function createTtyRuntime(options: TtyRunOptions): Promise<Runtime> {
  const runtime = createRuntime({
    workers: {
      fs: options.fsWorker,
      ...(options.processOwnerWorker ? { processOwner: options.processOwnerWorker } : {}),
      ...(options.notificationWorker ? { notification: options.notificationWorker } : {}),
    },
    filesystem: { storage: "memory" },
  })
  runtime.registerAdapter("tty-test", async (context, service) =>
    service.launchWorker(context, {
      worker: options.preview1Worker,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    }),
  )
  for (const [program, source] of Object.entries(options.guests)) {
    runtime.registerProgram(program, { adapter: "tty-test", source })
    await withinHangCap(
      runtime.filesystem.writeFile(program, source, { mode: 0o755 }),
      `writing ${program}`,
    )
  }
  return runtime
}

async function readUntilText(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  buffer: { text: string },
  marker: string,
): Promise<void> {
  while (!buffer.text.includes(marker)) {
    const chunk = await withinHangCap(
      reader.read(),
      `terminal output before ${JSON.stringify(marker)}, after ${JSON.stringify(buffer.text)}`,
    )
    if (chunk.done) throw new Error(`TTY output ended before seeing ${JSON.stringify(marker)}`)
    buffer.text += dec.decode(chunk.value, { stream: true })
  }
}

async function runScenario(path: string, options: TtyRunOptions): Promise<number[]> {
  const runtime = await createTtyRuntime(options)
  try {
    const { exit, stdout, stderr } = await withinHangCap(
      runtime.run(path, [], {
        stdout: { limitBytes: 4096 },
        stderr: { limitBytes: 4096 },
      }),
      path,
    )
    if (exit?.kind !== "exited" || exit.code !== 0) {
      throw new Error(
        `${path} ended with ${JSON.stringify(exit)} stderr=${dec.decode(stderr.bytes)}`,
      )
    }
    const bytes = stdout.bytes
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return Array.from({ length: bytes.byteLength >> 2 }, (_, index) =>
      view.getInt32(index * 4, true),
    )
  } finally {
    await withinHangCap(runtime.dispose(), "disposal")
  }
}

async function runHostInteractiveScenario(options: TtyRunOptions): Promise<number[]> {
  const runtime = await createTtyRuntime(options)
  try {
    const tty = runtime.openTerminal({ cols: 90, rows: 30 })
    const reader = tty.output.getReader()
    const acc = { text: "" }

    // 1. Canonical input, echo, raw mode switch, resize + SIGWINCH, raw byte read
    const cmd1 = runtime.spawn(TTY.hostInteractive, [], { terminal: tty })
    await readUntilText(reader, acc, "READY\r\n")
    expectPositive(tty.write(enc.encode("\x13discard\x15")), "kill edit")
    expectPositive(tty.write(enc.encode("\x11ab_2. \x12")), "reprint word prefix")
    expectPositive(tty.write(enc.encode("\x17hi\x7f\x01\x7f\t\x7fo\n")), "canonical input")
    await readUntilText(reader, acc, "MAPPED\r\n")
    if (
      !acc.text.includes("READY\r\ndiscard^U\r\nab_2. ^R\r\nab_2. " + "\b \b".repeat(6)) ||
      !acc.text.includes("ECHO:ho\r\n")
    ) {
      throw new Error("Incorrect kill, reprint or word erase: " + JSON.stringify(acc.text))
    }
    expectPositive(tty.write(enc.encode("\n\x7f\n\r")), "canonical data CR")
    await readUntilText(reader, acc, "BYTES\r\n")
    if (!acc.text.includes("MAPPED\r\n^M\b \b\b \b^M\r\nBYTES\r\n")) {
      throw new Error("Incorrect canonical CR echo: " + JSON.stringify(acc.text))
    }
    expectPositive(tty.write(enc.encode("\n\r")), "noncanonical LF and CR")
    await readUntilText(reader, acc, "RAW\r\n")
    if (!acc.text.includes("BYTES\r\n^J\r\nRAW\r\n")) {
      throw new Error("Incorrect noncanonical newline echo: " + JSON.stringify(acc.text))
    }
    if (!acc.text.includes("hi\b \b^A\b \b\b \b\t" + "\b".repeat(7) + "o\r\n")) {
      throw new Error("Incorrect canonical erase echo: " + JSON.stringify(acc.text))
    }
    tty.resize(120, 44)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expectPositive(tty.write(new Uint8Array([90])), "raw byte")
    await readUntilText(reader, acc, "OK\r\n")
    const res1 = await withinHangCap(cmd1.result, "the interactive program")

    // 2. Sequential spawn on the SAME terminal: Ctrl+C interrupts a tight CPU loop
    const cmd2 = runtime.spawn(TTY.hostCpuLoop, [], { terminal: tty })
    await readUntilText(reader, acc, "SPIN\r\n")
    expectPositive(tty.write(new Uint8Array([3])), "ctrl+c")
    const res2 = await withinHangCap(cmd2.result, "the interrupted loop")

    tty.close()
    const eof = await withinHangCap(reader.read(), "end of the interactive output")
    return [
      res1.exit?.kind === "exited" ? res1.exit.code : -1,
      res2.exit?.kind === "signaled" ? res2.exit.code : -1,
      eof.done ? 1 : 0,
    ]
  } finally {
    await withinHangCap(runtime.dispose(), "disposal")
  }
}

function expectPositive(n: number, label: string): void {
  if (n <= 0) throw new Error(`expected positive write for ${label}, got ${n}`)
}

async function waitSettle(ms: number): Promise<"timeout"> {
  return new Promise((resolve) => setTimeout(() => resolve("timeout"), ms))
}

async function withinHangCap<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cap = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle`)), HANG_CAP_MS)
  })
  try {
    return await Promise.race([promise, cap])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Write until the slave's input queues are full. Below capacity a refused write only means
 * the owner has not yet acknowledged earlier writes, which still count against the master
 * ingress ring, so writable() must resolve. No wall-clock window decides how much is accepted.
 * Refusals are counted rather than timed: a writable() that wakes without making room could
 * otherwise spin on microtasks where no timer can end it. The caller bounds the whole fill.
 */
async function fillTerminalInput(tty: RuntimeTerminal, block: Uint8Array): Promise<number> {
  let accepted = 0
  let refusals = 0
  while (accepted < TTY_INPUT_CAPACITY) {
    const written = tty.write(block)
    accepted += written
    if (written > 0) continue
    refusals++
    if (refusals > MAX_FILL_REFUSALS)
      throw new Error(`write refused ${refusals} times below input capacity at ${accepted} bytes`)
    await tty.writable()
  }
  return accepted
}

async function runHostBackpressureScenario(options: TtyRunOptions): Promise<number[]> {
  const runtime = await createTtyRuntime(options)
  try {
    // 1. Slave -> Host backpressure: slow host `output` stalls 100,000-byte slave writer
    const tty1 = runtime.openTerminal({ cols: 80, rows: 24 })
    let floodSettled = false
    const flood = runtime.spawn(TTY.hostOutputFlood, [], { terminal: tty1 })
    const floodDone = flood.result.then((res) => {
      floodSettled = true
      return res
    })
    await waitSettle(60)
    const stalledWhileUnread = !floodSettled

    const reader1 = tty1.output.getReader()
    let totalRead = 0
    while (totalRead < 100_000) {
      const chunk = await withinHangCap(reader1.read(), `flood output after ${totalRead} bytes`)
      if (chunk.done) break
      totalRead += chunk.value.byteLength
    }
    const floodRes = await withinHangCap(floodDone, "the flooding program")
    tty1.close()

    // 2. Host -> Slave backpressure: non-reading slave makes tty.write() return 0 and blocks writable()
    const tty2 = runtime.openTerminal({ cols: 80, rows: 24 })
    const reader2 = tty2.output.getReader()
    const acc = { text: "" }
    const delayed = runtime.spawn(TTY.hostDelayedReader, [], { terminal: tty2 })
    await readUntilText(reader2, acc, "HOLD\r\n")

    const block = new Uint8Array(INPUT_BLOCK_BYTES).fill(INPUT_BLOCK_BYTE)
    const accepted = await withinHangCap(
      fillTerminalInput(tty2, block),
      "filling the terminal input to capacity",
    )
    // Full: write refuses, and writable() stays pending until the guest reads. A correct
    // terminal never resolves it here, so the window cannot fail on a slow host.
    const refusedAtCapacity = tty2.write(block) === 0
    let writableSettled = false
    const pendingWritable = tty2.writable().then(() => {
      writableSettled = true
    })
    await waitSettle(PENDING_WRITABLE_WINDOW_MS)
    const writableBlocked = refusedAtCapacity && !writableSettled
    // Release the guest to start draining fd 0 -> pending tty.writable() must resolve!
    await withinHangCap(runtime.filesystem.writeFile("/go", new Uint8Array([1])), "writing /go")
    await withinHangCap(pendingWritable, "writable() after the guest read")
    const afterResume = tty2.write(new Uint8Array([SENTINEL_BYTE]))
    await readUntilText(reader2, acc, "DONE\r\n")
    const delayedRes = await withinHangCap(delayed.result, "the delayed reader")
    tty2.close()
    const eof2 = await withinHangCap(reader2.read(), "end of the delayed output")

    return [
      stalledWhileUnread ? 1 : 0,
      totalRead,
      floodRes.exit?.kind === "exited" ? floodRes.exit.code : -1,
      accepted === TTY_INPUT_CAPACITY ? 1 : 0,
      writableBlocked ? 1 : 0,
      afterResume,
      delayedRes.exit?.kind === "exited" ? delayedRes.exit.code : -1,
      eof2.done ? 1 : 0,
    ]
  } finally {
    await withinHangCap(runtime.dispose(), "disposal")
  }
}

export async function runTtyScenarios(options: TtyRunOptions): Promise<TtyReports> {
  const reports: Record<string, number[]> = {}
  for (const path of TTY_SCENARIOS) reports[path] = await runScenario(path, options)
  reports[TTY.hostInteractive] = await runHostInteractiveScenario(options)
  reports[TTY.hostOutputFlood] = await runHostBackpressureScenario(options)
  return reports
}

function expectEqual(found: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    found.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
  }
}

export function ttyFailures(reports: TtyReports): string[] {
  const found: string[] = []
  // duplex: [ptsBefore=44(ENOENT), ptsLive=0, masterKind=2, slaveKind=2, hasOk=1, rawByte=33('!'), rows=42, cols=132, sigwinch=28, childExit=0, sighup=1, ptsAfter=44(ENOENT)]
  expectEqual(found, "duplex", reports[TTY.duplex], [44, 0, 2, 2, 1, 33, 42, 132, 28, 0, 1, 44])
  // ctrlc: [err=27(EINTR), sig=2(SIGINT), ioctlRc=0, firstByte=111('o'), master echo, childExit=0]
  const echo = Array.from(enc.encode("^Cok\r\n"))
  expectEqual(found, "ctrlc", reports[TTY.ctrlc], [27, 2, 0, 111].concat(echo, 0))
  // grandchild: [inheritedFlags=4, badExec=-44(ENOENT), cloexecErr=8(EBADF), afterFlags=0, 'g'=103, '\r'=13, childExit=0, eioErr=29(EIO)]
  expectEqual(found, "grandchild", reports[TTY.grandchild], [4, -44, 8, 0, 103, 13, 0, 29])
  // The quote and quoted LF echoes each commit as a pair. Only the pipe fires before
  // the real terminator. FIONREAD is zero, then two reads return A LF and B LF.
  const quoted = Array.from(enc.encode("A^\b^J")).concat(1, 20, 0, 2, 65, 10, 2, 66, 10)
  // The original EOF, zero-length and line checks include the slave's IN | OUT flags.
  expectEqual(found, "poll", reports[TTY.poll], quoted.concat(1, 10, 0, 0x8500, 4, 0, 0, 4))
  // hostInteractive: [interactiveExit=0, ctrlcSignal=2(SIGINT), eof=1]
  expectEqual(found, "hostInteractive", reports[TTY.hostInteractive], [0, 2, 1])
  // hostBackpressure: [stalled=1, totalRead=100000, floodExit=0, filledIngress=1, writableBlocked=1, afterResume=1, delayedExit=0, eof=1]
  expectEqual(
    found,
    "hostBackpressure",
    reports[TTY.hostOutputFlood],
    [1, 100000, 0, 1, 1, 1, 0, 1],
  )
  return found
}
