/** Terminals of the page on real tables, with programs that are functions here. */
import { afterAll, expect, test } from "bun:test"
import { EBUSY } from "../../../../../core/control/errno.ts"
import { isOpen, terminalWord } from "../../../audit/terminal-rows.ts"
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import type {
  RunningCommand,
  SpawnCommandOptions,
} from "../../../../../kernel/page/types/commands.ts"
import { FdFlag, Open } from "../../../../../kernel/abi/wire.ts"
import { Access, Errno, F, G, MAX_TERMINALS, T } from "../../../../../kernel/tables/layout.ts"
import type { KernelLayout } from "../../../../../kernel/tables/memory.ts"
import { Lflag, TermiosWord } from "../../../../../kernel/tables/termios.ts"
import {
  L as LineWord,
  PTY_MAJOR,
  Y as TerminalRow,
} from "../../../../../kernel/tables/terminal.ts"
import { TERMINAL_BASE } from "../../../core.ts"
import { type Behaviour, type FakeProgram, type Made, makeRuntime } from "../fake-worker.ts"
import { type Rivalry, Turn } from "../lock-rival.ts"
import { ENDS_OF_A_START, endOf, lettersOf, Looking, messageOf, type, typeAll } from "./looking.ts"
import { DEADLINE_MS, playDeadline } from "../../played.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const LINES = 50
/** What a program outside a command prints. No letter is that. */
const FOREIGN = "#"
const PIECE = 1000
const CLOSED = "closed"
/** More than a terminal takes to open when the system runs and the lock is free. */
const OPENING_STEPS = 60
const decoder = new TextDecoder()
const encoder = new TextEncoder()

/** What a program does with its terminal. It never sleeps in the kernel. */
class Side {
  constructor(
    private readonly program: FakeProgram,
    private readonly fd = 0,
  ) {
    program.calls.setFlags(fd, FdFlag.NONBLOCK)
  }
  /** Where the program's errors go. */
  errors(): Side {
    return new Side(this.program, 2)
  }
  async write(bytes: Uint8Array): Promise<void> {
    const { calls } = this.program
    for (let at = 0; at < bytes.length;)
      at += await this.until(() => calls.writeTo(this.fd, bytes.subarray(at)))
  }
  async read(): Promise<Uint8Array> {
    const { calls } = this.program
    const bytes = new Uint8Array(4096)
    const count = await this.until(() => calls.readFrom(this.fd, bytes))
    return bytes.subarray(0, count)
  }
  private async until(work: () => number): Promise<number> {
    for (;;) {
      const result = await this.program.until(work)
      if (result >= 0) return result
      if (result !== -Errno.AGAIN) throw new Error(`errno ${-result}`)
      await Bun.sleep(0)
    }
  }
}
type Play = (side: Side, program: FakeProgram) => Promise<number>
/** Does `work` with a runtime that has these programs in `/bin`, and ends it. */
async function withPrograms<T>(
  plays: Readonly<Record<string, Play>>,
  work: (made: Made) => Promise<T>,
  beside?: (memory: SharedArrayBuffer, at: KernelLayout) => Promise<void>,
): Promise<T> {
  const programs = Object.entries(plays).map(([name, play]): [string, Behaviour] => [
    `/bin/${name}`,
    (program) => play(new Side(program), program),
  ])
  const made = makeRuntime(Object.fromEntries(programs), {}, beside)
  try {
    return await work(made)
  } finally {
    await made.runtime.dispose()
  }
}
const prints: Play = async (side) => {
  for (let line = 0; line < LINES; line++) {
    await side.write(encoder.encode(`${line}\n`))
    await Bun.sleep(1)
  }
  return 0
}
/** Says each line again until there is an empty one. */
const repeats: Play = async (side) => {
  for (let line = await side.read(); line.length > 0; line = await side.read())
    await side.write(line)
  return 0
}
const sleeps: Play = (_, { sleep }) => sleep()

test("closeAndDrain saves the last write for a late reader while close drops it", async () => {
  const last: Play = async (side) => {
    await side.write(encoder.encode("final"))
    return 0
  }
  await withPrograms({ last }, async ({ runtime, worker }) => {
    const terminal = runtime.openTerminal()
    await runtime.run("/bin/last", [], { terminal })
    const draining = terminal.closeAndDrain()
    expect(terminal.closeAndDrain()).toBe(draining)
    expect(() => runtime.spawn("/bin/last", [], { terminal })).toThrow("Terminal is closed")
    terminal.close()
    await draining
    expect(openIn(worker)).toBe(0)
    expect(await new Response(terminal.output).text()).toBe("final")
    const next = runtime.openTerminal()
    await runtime.run("/bin/last", [], { terminal: next })
    next.close()
    expect(await new Response(next.output).text()).toBe("")
  })
})
test("closeAndDrain hangs up a live writer even if nobody reads", async () => {
  const printed = Promise.withResolvers<void>()
  const stays: Play = async (side, { sleep }) => {
    await side.write(encoder.encode("here"))
    printed.resolve()
    return sleep()
  }
  await withPrograms({ stays }, async ({ runtime, worker }) => {
    const terminal = runtime.openTerminal()
    const command = runtime.spawn("/bin/stays", [], { terminal })
    await printed.promise
    await terminal.closeAndDrain()
    expect((await command.result).exit).toMatchObject({ kind: "signaled", code: 1 })
    expect(openIn(worker)).toBe(0)
  })
})
test.each([
  ["paused", false],
  ["cancelled", true],
])("closeAndDrain after the reader has %s", async (_, cancel) => {
  const rest = Promise.withResolvers<void>()
  const parts: Play = async (side) => {
    await side.write(encoder.encode("first"))
    await rest.promise
    await side.write(encoder.encode("last"))
    return 0
  }
  await withPrograms({ parts }, async ({ runtime, worker }) => {
    const terminal = runtime.openTerminal()
    const reader = terminal.output.getReader()
    const command = runtime.spawn("/bin/parts", [], { terminal })
    expect(decoder.decode((await reader.read()).value)).toBe("first")
    if (cancel) await reader.cancel()
    rest.resolve()
    await command.result
    await terminal.closeAndDrain()
    expect(openIn(worker)).toBe(0)
    if (!cancel) expect(decoder.decode((await reader.read()).value)).toBe("last")
    expect((await reader.read()).done).toBe(true)
  })
})
test("output that nobody reads wakes the page once, and is all there later", async () => {
  await withPrograms({ prints }, async ({ runtime, worker }) => {
    const terminal = runtime.openTerminal()
    const before = Atomics.load(worker.words, G.ScreenWake)
    await runtime.run("/bin/prints", [], { terminal })
    expect(Atomics.load(worker.words, G.ScreenWake) - before).toBeLessThanOrEqual(1)
    const screen = new Looking(terminal)
    await screen.until(`${LINES - 1}\r\n`)
    expect(screen.text.split("\r\n")).toEqual(
      Array.from({ length: LINES }, (_, line) => String(line)).concat(""),
    )
  })
})
test("keys and answers pass while somebody else takes the lock all the time", async () => {
  const rival = new Worker(new URL("../lock-rival.ts", import.meta.url))
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const compete = async (memory: SharedArrayBuffer, at: KernelLayout): Promise<void> => {
    rival.postMessage({ memory, at, state } satisfies Rivalry)
    while (Atomics.load(state, 0) === Turn.NOT_YET) await Bun.sleep(0)
  }
  try {
    await withPrograms(
      { repeats, sleeps },
      async ({ runtime }) => {
        const terminal = runtime.openTerminal()
        const screen = new Looking(terminal)
        const command = runtime.spawn("/bin/repeats", [], { terminal })
        for (let line = 0; line < LINES; line++) {
          type(terminal, `${line}\n`)
          // Its echo, and what the program says.
          await screen.until(`${line}\r\n`)
          await screen.until(`${line}\r\n`)
        }
        terminal.close()
        await command.result
      },
      compete,
    )
  } finally {
    Atomics.store(state, 0, Turn.OVER)
    rival.terminate()
  }
}, 60_000)
test("a paste that is longer than all queues arrives whole", async () => {
  const LONG = 300_000
  let got = 0
  let isRight = true
  const swallows: Play = async (side) => {
    while (got < LONG) {
      const line = await side.read()
      for (const [at, byte] of line.entries())
        isRight &&= (got + at) % 100 === 99 ? byte === 10 : byte === 97 + ((got + at) % 26)
      got += line.length
    }
    return 0
  }
  await withPrograms({ swallows }, async ({ runtime }) => {
    const terminal = runtime.openTerminal()
    const command = runtime.spawn("/bin/swallows", [], { terminal })
    const lines = lettersOf(LONG).map((byte, at) => (at % 100 === 99 ? 10 : byte))
    const drained = new Looking(terminal).end()
    await typeAll(terminal, lines)
    await command.result
    terminal.close()
    await drained
  })
  expect({ got, isRight }).toEqual({ got: LONG, isRight: true })
}, 60_000)
test("a size that is set before the terminal is open is the one it gets", async () => {
  await withPrograms({}, async ({ runtime, worker }) => {
    const terminal = runtime.openTerminal({ cols: 10, rows: 5 })
    terminal.resize(111, 37)
    type(terminal, "x")
    await new Looking(terminal).until("x")
    const size = [T.Rows, T.Columns].map((word) => terminalWord(worker, 0, word))
    expect(size).toEqual([37, 111])
  })
})
test("a size or an end that comes while the terminal opens is not forgotten", async () => {
  await withPrograms({}, async ({ runtime, worker }) => {
    await runtime.filesystem.ready()
    for (let steps = 0; steps < OPENING_STEPS; steps++) {
      const closed = runtime.openTerminal()
      const resized = runtime.openTerminal()
      for (let step = 0; step < steps; step++) await Promise.resolve()
      closed.close()
      resized.resize(100, 10 + steps)
      type(resized, "x")
      await new Looking(resized).until("x")
      await Bun.sleep(1)
      const rows = Array.from({ length: MAX_TERMINALS }, (_, at) => at)
        .filter((at) => isOpen(worker, at))
        .map((at) => terminalWord(worker, at, T.Rows))
      expect(rows).toEqual([10 + steps])
      resized.close()
      await Bun.sleep(1)
    }
  })
})
test("a key that comes at any step of the opening is in the kernel at once", async () => {
  await withPrograms({}, async ({ runtime, worker }) => {
    // This one stays open. The page watches already then, and doesn't look again because of the next one.
    const first = runtime.openTerminal()
    type(first, "x")
    await new Looking(first).until("x")
    const late: number[] = []
    for (let steps = 0; steps < OPENING_STEPS; steps++) {
      await Bun.sleep(1)
      const terminal = runtime.openTerminal()
      for (let step = 0; step < steps; step++) await Promise.resolve()
      type(terminal, "x")
      // The page's timer doesn't come in between, because these are all microtasks.
      for (let step = 0; step < OPENING_STEPS; step++) await Promise.resolve()
      // Nobody reads on the page, so its echo is still there.
      const [end, begin] = [LineWord.Shown, LineWord.OutTail].map((word) =>
        terminalWord(worker, 1, T.Rules + word),
      )
      if (end === begin) late.push(steps)
      terminal.close()
    }
    expect(late).toEqual([])
  })
})
test("a terminal that is closed before it is open, or whose runtime ends, leaves none in the kernel", async () => {
  await withPrograms({ sleeps }, async ({ runtime, worker }) => {
    for (let i = 0; i < 3; i++) runtime.openTerminal().close()
    const terminal = runtime.openTerminal()
    type(terminal, "x")
    await new Looking(terminal).until("x")
    expect(openIn(worker)).toBe(1)
    const command = runtime.spawn("/bin/sleeps", [], { terminal: true })
    await Bun.sleep(20)
    expect(openIn(worker)).toBe(3)
    await command.kill()
    await runtime.dispose()
    expect(openIn(worker)).toBe(0)
  })
})
test("only the session that has a terminal keeps others from it", async () => {
  await withPrograms({ sleeps, prints }, async ({ runtime }) => {
    const terminal = runtime.openTerminal()
    const first = runtime.spawn("/bin/sleeps", [], { terminal })
    const busy = { errno: EBUSY, message: "Terminal is busy with another command" }
    await expect(runtime.run("/bin/prints", [], { terminal })).rejects.toMatchObject(busy)
    await Bun.sleep(20)
    await expect(runtime.run("/bin/prints", [], { terminal })).rejects.toMatchObject(busy)
    await first.kill()
    const none = await runtime.run("/bin/none", [], { terminal })
    expect(none.exit).toMatchObject({ kind: "start-failed", error: "ENOENT" })
    const last = await runtime.run("/bin/prints", [], { terminal })
    expect(last.exit).toMatchObject({ kind: "exited", code: 0 })
  })
})
test("a terminal that closes while its command waits for the start fails the command", async () => {
  await withPrograms({ sleeps }, async ({ runtime }) => {
    const terminal = runtime.openTerminal()
    const { result } = runtime.spawn("/bin/sleeps", [], { terminal })
    terminal.close()
    expect(await messageOf(result)).toBe("Terminal is closed")
  })
})
test("a terminal waits for keys again after one whose input was over had its row", async () => {
  const waits: Play = async (side) => (decoder.decode(await side.read()) === "later\n" ? 0 : 1)
  await withPrograms({ waits }, async ({ runtime }) => {
    // Nobody types at this one, so its program reads the end at once.
    const { exit } = await runtime.run("/bin/waits", [], { terminal: true })
    expect(exit).toMatchObject({ kind: "exited", code: 1 })
    const terminal = runtime.openTerminal()
    const command = runtime.spawn("/bin/waits", [], { terminal })
    await Bun.sleep(20)
    type(terminal, "later\n")
    expect((await command.result).exit).toMatchObject({ kind: "exited", code: 0 })
  })
})
test("after a callback has failed, that of the other output is not called either", async () => {
  const both: Play = async (side, { sleep }) => {
    await Promise.all([side.write(encoder.encode("a")), side.errors().write(encoder.encode("b"))])
    return sleep()
  }
  await withPrograms({ both }, async ({ runtime }) => {
    const heard: string[] = []
    const fails = (what: string) => (): undefined => {
      heard.push(what)
      throw new Error("enough")
    }
    const { result } = runtime.spawn("/bin/both", [], {
      terminal: true,
      stdout: { onChunk: fails("output") },
      stderr: { onChunk: fails("errors") },
    })
    expect(await messageOf(result)).toBe("enough")
    expect(heard).toHaveLength(1)
  })
})
test("after the source of the input has failed, no callback hears of more output", async () => {
  const { promise: failed, resolve } = Promise.withResolvers<void>()
  const goesOn: Play = async (side, { sleep }) => {
    await side.errors().write(encoder.encode("first"))
    await failed
    await side.errors().write(encoder.encode("more"))
    return sleep()
  }
  await withPrograms({ goesOn }, async ({ runtime }) => {
    const heard: string[] = []
    let source!: ReadableStreamDefaultController<Uint8Array>
    const stdin = new ReadableStream<Uint8Array>({ start: (given) => void (source = given) })
    const onChunk = (bytes: Uint8Array): undefined => {
      heard.push(decoder.decode(bytes))
      source.error(new Error("no more input"))
      resolve()
    }
    const { result } = runtime.spawn("/bin/goesOn", [], {
      terminal: true,
      stdin,
      stderr: { onChunk },
    })
    expect(await messageOf(result)).toBe("no more input")
    expect(heard).toEqual(["first"])
  })
})
test.each([
  ["lines", Lflag.ICANON, "typed\r\n"],
  // A newline has no meaning there, so its echo is that of a control character.
  ["single keys", 0, "typed^J"],
])("what was typed comes before the end of an input that is over, in %s", async (_, mode, echo) => {
  const reads: Play = async (side) => {
    const [first, second] = [await side.read(), await side.read()]
    return decoder.decode(first) === "typed\n" && second.length === 0 ? 0 : 1
  }
  await withPrograms({ reads }, async ({ runtime, worker }) => {
    const terminal = runtime.openTerminal()
    const screen = new Looking(terminal)
    type(terminal, "x\x7f")
    await screen.until("x\b \b")
    const row = worker.words.subarray(TERMINAL_BASE)
    const flags = T.Termios + TermiosWord.LFLAG
    row[flags] = (row[flags]! & ~Lflag.ICANON) | mode
    type(terminal, "typed\n")
    await screen.until(echo)
    row[TerminalRow.InputOver] = 1
    const { exit } = await runtime.run("/bin/reads", [], { terminal })
    expect(exit).toMatchObject({ kind: "exited", code: 0 })
  })
})
for (const [what, stdio] of [
  ["on it", {}],
  ["with nothing open", { stdin: CLOSED, stdout: CLOSED, stderr: CLOSED }],
] as const)
  test(`a terminal that closes at any step of a start ends the command, ${what}, and the next one stays free`, async () => {
    const strays: Play = async (side, { sleep }) => {
      if (!("stdin" in stdio)) await side.write(encoder.encode("stray"))
      return sleep()
    }
    const ends = new Set<string>()
    await withPrograms({ strays, prints }, async ({ runtime, worker }) => {
      for (let steps = 0; steps < OPENING_STEPS; steps++) {
        const first = runtime.openTerminal()
        type(first, "x")
        await new Looking(first).until("x")
        const command = runtime.spawn("/bin/strays", [], { terminal: first, ...stdio })
        for (let step = 0; step < steps; step++) await Promise.resolve()
        first.close()
        const second = runtime.openTerminal()
        const screen = new Looking(second)
        ends.add(await endOf(command))
        // It would be busy if the first command had come to it.
        const next = runtime.spawn("/bin/prints", [], { terminal: second })
        expect(await screen.until("0\r\n")).toBe("")
        expect((await next.result).exit).toMatchObject({ kind: "exited", code: 0 })
        second.close()
        await Bun.sleep(0)
      }
      expect(openIn(worker)).toBe(0)
    })
    expect(Array.from(ends).toSorted()).toEqual(ENDS_OF_A_START)
  }, 60_000)
test("a runtime that can't start says so to everybody who uses its terminal", async () => {
  const runtime = createRuntime({}, () => Promise.reject(new Error("no room")))
  const terminal = runtime.openTerminal()
  while (terminal.write(new Uint8Array(1000)) > 0);
  const read = terminal.output.getReader().read()
  const room = messageOf(terminal.writable())
  expect(await messageOf(read)).toBe("no room")
  expect(await room).toBe("no room")
  expect(() => type(terminal, "x")).toThrow("no room")
  terminal.close()
  await runtime.dispose()
})
test("a callback that throws ends a command with terminal: true", async () => {
  const floods: Play = async (side) => {
    for (;;) await side.write(lettersOf(1000))
  }
  await withPrograms({ floods }, async ({ runtime, worker }) => {
    const stdout = {
      onChunk: () => {
        throw new Error("enough")
      },
    }
    const command = runtime.run("/bin/floods", [], { terminal: true, stdout })
    expect(await messageOf(command)).toBe("enough")
    expect(openIn(worker)).toBe(0)
  })
})
test("too many commands with terminal: true end like all others that find no room", async () => {
  await withPrograms({ sleeps }, async ({ runtime }) => {
    const all = Array.from({ length: MAX_TERMINALS }, () => runtime.openTerminal())
    await Promise.all(
      all.map((terminal) => (type(terminal, "x"), new Looking(terminal).until("x"))),
    )
    const { exit } = await runtime.run("/bin/sleeps", [], { terminal: true })
    expect(exit).toMatchObject({ kind: "start-failed", error: "EAGAIN" })
  })
})
test("output of terminal: true comes as it was written", async () => {
  const says: Play = async (side) => {
    await side.write(encoder.encode("a\nb\r\n\t\x04"))
    return (await side.read()).length
  }
  await withPrograms({ says }, async ({ runtime }) => {
    const { exit, stdout } = await runtime.run("/bin/says", [], { terminal: true })
    expect(decoder.decode(stdout.bytes)).toBe("a\nb\r\n\t\x04")
    expect(exit).toMatchObject({ kind: "exited", code: 0 })
  })
})
/** `program` opens the terminal of the one in slot `other` by its name. */
function opensToo({ worker, beside }: Made, program: FakeProgram, other: number): Side {
  const number = worker.fileWord(worker.file(other, 0), F.Target)
  const path = `/dev/pts/${number}`
  beside.root.mkdir("/dev/pts")
  beside.root.device(path, PTY_MAJOR + number)
  const fd = program.calls.open(path, { how: Open.NOCTTY, access: Access.Read | Access.Write })
  if (fd < 0) throw new Error(`${path} can't be opened: ${fd}`)
  return new Side(program, fd)
}
test.each<[what: string, options: SpawnCommandOptions]>([
  ["a kill", {}],
  ["its deadline", { deadlineMs: DEADLINE_MS }],
  ["the end of its first program, which stops it", { onLeaderExit: "stop" }],
])(
  "a command with terminal: true has all that it wrote after %s, and waits for nobody outside it",
  async (_, options) => {
    const [printed, taken] = [Promise.withResolvers<number>(), Promise.withResolvers<void>()]
    const letters = lettersOf(100_000)
    let made: Made
    const says: Play = async (side, { slot, sleep }) => {
      printed.resolve(slot)
      await taken.promise
      for (let written = 0; written < letters.length; written += PIECE)
        await side.write(letters.subarray(written, written + PIECE))
      if (options.deadlineMs) expire()
      else if (!options.onLeaderExit) void command.kill()
      return options.onLeaderExit ? 0 : sleep()
    }
    const floods: Play = async (_side, program) => {
      const outside = opensToo(made, program, await printed.promise)
      await outside.write(encoder.encode(FOREIGN))
      taken.resolve()
      // It fails once the page has closed the terminal.
      const flood = async (): Promise<never> => {
        for (; ; await Bun.sleep(0)) await outside.write(encoder.encode(FOREIGN))
      }
      return flood().catch(() => program.sleep())
    }
    let command: RunningCommand
    let expire: () => void
    await withPrograms({ says, floods }, async (all) => {
      made = all
      const { runtime, worker } = all
      const limits = { stdout: { limitBytes: 10 * letters.length } }
      ;({ command, expire } = playDeadline(() =>
        runtime.spawn("/bin/says", [], { terminal: true, ...limits, ...options }),
      ))
      const other = runtime.spawn("/bin/floods")
      const { stdout } = await command.result
      const text = decoder.decode(stdout.bytes)
      expect(text).toContain(FOREIGN)
      const own = text.replaceAll(FOREIGN, "")
      expect(own).toBe(decoder.decode(letters))
      // The other one still has it open.
      await other.kill()
      expect(openIn(worker)).toBe(0)
    })
  },
)
test("a command with terminal: true that nobody stops has the output of all who have its terminal", async () => {
  const [printed, taken] = [Promise.withResolvers<number>(), Promise.withResolvers<void>()]
  let made: Made
  const says: Play = async (side, { slot }) => {
    await side.write(encoder.encode("first "))
    printed.resolve(slot)
    await taken.promise
    return 0
  }
  const { promise: isOver, resolve: goOn } = Promise.withResolvers<void>()
  const holds: Play = async (_side, program) => {
    const outside = opensToo(made, program, await printed.promise)
    taken.resolve()
    await isOver
    await outside.write(encoder.encode("last"))
    return 0
  }
  await withPrograms({ says, holds }, async (all) => {
    made = all
    const command = all.runtime.spawn("/bin/says", [], { terminal: true })
    const other = all.runtime.spawn("/bin/holds")
    const ended = command.result.then(() => "over")
    expect(await Promise.race([ended, Bun.sleep(100)])).toBeUndefined()
    goOn()
    expect(decoder.decode((await command.result).stdout.bytes)).toBe("first last")
    await other.result
  })
})

const openIn = (kernel: Made["worker"]): number => {
  return Array.from({ length: MAX_TERMINALS }, (_, at) => isOpen(kernel, at)).filter(Boolean).length
}
