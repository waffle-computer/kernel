/** What a person does at a shell. Every case runs on a terminal of its own, in Bun and in browsers. */
import type { ExitStatus } from "../combined/driver.ts"
import { NETWORK_CASES } from "./network-cases.ts"
import type { Outside } from "./outside.ts"
import type { WatchBatch, WatchOptions } from "./page-watch.ts"
import { PROMPT, type Talk } from "./talk.ts"

export interface Place {
  /** Opens a shell or another program on a new terminal. `gateway` takes its connections to other computers. */
  open(
    argv: readonly string[],
    env?: Readonly<Record<string, string>>,
    gateway?: number,
  ): Promise<{ readonly talk: Talk; readonly ended: Promise<ExitStatus>; close(): void }>
  /** Runs a script without a terminal, and answers what it printed. */
  sh(script: string): Promise<string>
  /** Has the page watch files. */
  watch(path: string, options: WatchOptions): Promise<() => Promise<void>>
  /** Has the page hold the other ends of connections. */
  outside(): Promise<Outside>
  /** What the page itself learns about a file: from TypeScript, and from the core in Rust if the kernel has it. */
  facts(
    path: string,
    follow: boolean,
  ): Promise<{ readonly typescript: string; readonly rust?: string }>
}
export type Case = (place: Place) => Promise<void>

const SHOW_CURSOR = "\x1b[?25h"
const LEFT = "\x1b[D"
const RIGHT = "\x1b[C"
const DASH = ["/usr/bin/dash", "-i"]
const BASH = ["/usr/bin/bash", "--norc", "--noprofile", "-i"]
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function same(got: unknown, wanted: unknown): void {
  if (JSON.stringify(got) !== JSON.stringify(wanted))
    throw new Error(`got ${JSON.stringify(got)}, wanted ${JSON.stringify(wanted)}`)
}
const TERMINAL = "/dev/tty"
/**
 * The facts of a file that both cores tell alike. Only Rust says for the name of a terminal what it says for a descriptor of it, which
 * has another number and file system, the first two facts. `tests/kernel/core/terminal-names.ts` has the cases for it.
 */
const sharedFacts = (path: string, facts: string): string =>
  path === TERMINAL ? facts.split(" ").slice(2).join(" ") : facts
/** The lines that are only a number. */
const numbers = (text: string): string[] =>
  text.split("\n").filter((line) => /^(?:\x1b\[\w+|\r)*\d+\r?$/.test(line))
function has(text: string, wanted: string | RegExp): void {
  if (typeof wanted === "string" ? !text.includes(wanted) : !wanted.test(text))
    throw new Error(`${JSON.stringify(text)} lacks ${String(wanted)}`)
}
/** Starts a program and waits until the shell has set the terminal back. Keys before that belong to the shell, on Linux as well. */
async function start(talk: Talk, command: string): Promise<void> {
  talk.type(`echo go; ${command}\n`)
  await talk.see("go\r\n")
}
const NOTED_WITHIN_MS = 60
/**
 * A key, a moment after what is on the screen. Ctrl-Z or Ctrl-C would come too early for bash otherwise.
 * The released bash forgets which job is the current one if a program stops before bash has noted it as a job. On Linux
 * bash has its child wait for that, a choice of its `configure` that the release lacks. And `fg` prints the command before
 * the job has the terminal, so that a key that comes at once reaches bash itself, on Linux as well.
 * A Ctrl-C that comes after bash has shown its prompt and before it waits for a key is printed and then forgotten until
 * the next key. Bash 5.3 does the same on Linux when its output is slow.
 */
async function press(talk: Talk, key: string): Promise<void> {
  await sleep(NOTED_WITHIN_MS)
  talk.type(key)
}
/** What `guests/writers.c` prints on Linux, about programs that write to one terminal at the same time. */
const WRITERS = {
  short: "200000 a, 1 b\n",
  long: "200000 a, 200000 b\n",
  pieces: "200000 a, 1 b\n",
  nonblocking: "EAGAIN, poll says 0\n",
  killed: "the second one went on\n",
  stopped: "stopped, the second one went on, and the first one too\n",
  handler: "200001 bytes, 1 from the handler\n",
  "handler-waits": "both are through\n",
  partial: "a part, the second one went on\n",
  lines: "0 lines torn\n",
}
const ENDS_WITHIN_MS = 1000
/** A case for both shells. */
const inShells = (
  name: string,
  run: (talk: Talk, place: Place) => Promise<void>,
  shells = { dash: DASH, bash: BASH },
): Record<string, Case> =>
  Object.fromEntries(
    Object.entries(shells).map(([shell, argv]) => [
      `${name} in ${shell}`,
      async (place: Place) => {
        const { talk, ended } = await place.open(argv)
        await talk.see(PROMPT)
        await run(talk, place)
        talk.type("exit\n")
        if ((await Promise.race([ended.then(() => true), sleep(5000)])) !== true)
          throw new Error(`the shell did not end: ${JSON.stringify(talk.text.slice(-300))}`)
      },
    ]),
  )

export const CASES: Record<string, Case> = {
  ...inShells("a command", async (talk) => {
    has(await talk.command("echo one two"), "one two\r\n")
  }),
  ...inShells("editing a line", async (talk) => {
    talk.type("echo hellp\x7fo wrong\x17right\n")
    await talk.see("\n")
    has(await talk.see(PROMPT), "hello right\r\n")
  }),
  ...inShells("Ctrl-C at the prompt and at a program", async (talk) => {
    talk.type("echo never")
    await talk.see("never")
    await press(talk, "\x03")
    await talk.see(PROMPT)
    await start(talk, "cat")
    talk.type("back\n")
    await talk.see("back\r\nback\r\n")
    talk.type("\x03")
    await talk.see(PROMPT)
    has(await talk.command("echo status $?"), "status 130")
  }),
  ...inShells("Ctrl-C at a program that only computes", async (talk) => {
    talk.type("term spin 20000 aloud\n")
    await talk.see("spins")
    talk.type("\x03")
    await talk.see(PROMPT, 3000)
  }),
  ...inShells("Ctrl-D ends input", async (talk) => {
    await start(talk, "wc -c")
    talk.type("abc\n\x04")
    has(await talk.see(PROMPT), "4\r\n")
    await start(talk, "cat")
    talk.type("no newline\x04\x04")
    await talk.see("no newlineno newline")
    await talk.see(PROMPT)
  }),
  ...inShells("Ctrl-Z, jobs, bg and fg", async (talk) => {
    await start(talk, "cat")
    // Once it has read a line, it also has the terminal, and so gets the signals.
    talk.type("x\n")
    await talk.see("x\r\nx\r\n")
    await press(talk, "\x1a")
    has(await talk.see(PROMPT), "Stopped")
    has(await talk.command("jobs"), "cat")
    // In the background it wants to read, so it stops again by itself.
    talk.type("bg\n")
    await talk.see(PROMPT)
    await sleep(100)
    has(await talk.command("jobs"), /Stopped.*cat/s)
    talk.type("fg\n")
    await talk.see("cat\r\n")
    talk.type("again\n")
    await talk.see("again\r\nagain\r\n")
    talk.type("\x04")
    await talk.see(PROMPT)
    same((await talk.command("jobs")).trim(), "")
  }),
  ...inShells("a job in the background ends", async (talk) => {
    talk.type("term spin 200 &\n")
    await talk.see(PROMPT)
    // It says so just before it ends.
    await talk.see("spun")
    await press(talk, "\n")
    await talk.see("Done")
    await talk.see(PROMPT)
  }),
  ...inShells("stopping a pipeline", async (talk) => {
    await start(talk, "cat | cat | cat")
    talk.type("x\n")
    await talk.see("x\r\nx\r\n")
    await press(talk, "\x1a")
    has(await talk.see(PROMPT), "Stopped")
    talk.type("fg\n")
    await talk.see("cat | cat | cat\r\n")
    talk.type("y\n")
    await talk.see("y\r\ny\r\n")
    talk.type("\x04")
    await talk.see(PROMPT)
  }),
  ...inShells("the group and session of a job", async (talk) => {
    has(
      await talk.command("term groups"),
      "pid leads its group, session of its parent, foreground yes",
    )
    has(await talk.command("term groups | cat"), "foreground yes")
  }),
  ...inShells("keys in raw mode", async (talk) => {
    talk.type("term keys\n")
    await talk.see("ready")
    talk.type("a\x03\r\n\x1b[A\x7f")
    await talk.see("<61><03><0d><0a><1b><5b><41><7f>")
    talk.type("q")
    await talk.see("bye")
    await talk.see(PROMPT)
    has(await talk.command("echo cooked"), "cooked\r\n")
  }),
  "reads with time limits": async (place) => {
    const { talk } = await place.open(DASH)
    await talk.see(PROMPT)
    has(await talk.command("term timed 0 2"), "got 0 after the limit")
    talk.type("term timed 5 2\n")
    await talk.see("ready")
    talk.type("ab")
    await talk.see("got 2 after the limit")
    talk.type("term timed 3 0\n")
    await talk.see("ready")
    talk.type("ab")
    await sleep(50)
    talk.type("c")
    await talk.see("got 3 after")
  },
  "reading in the background": async (place) => {
    const { talk } = await place.open(DASH)
    await talk.see(PROMPT)
    talk.type("term background ignored &\n")
    await talk.see("read -1 I/O error signal 0")
    talk.type("term background caught &\n")
    await talk.see("read -1 Interrupted system call signal 21")
  },
  "a new window size": async (place) => {
    const { talk } = await place.open(DASH)
    await talk.see(PROMPT)
    talk.type("term size 2\n")
    await talk.see("size 24 80")
    talk.screen.resize(30, 100)
    await talk.see("size 30 100")
    talk.screen.resize(10, 20)
    await talk.see("size 10 20")
    await talk.see(PROMPT)
  },
  "a child that stops and goes on": async (place) => {
    const { talk } = await place.open(DASH)
    await talk.see(PROMPT)
    has(await talk.command("term watch"), "stopped 1 by 19\r\ncontinued 1\r\nended 1 with 7\r\n")
  },
  "keys and a pipe at once": async (place) => {
    const { talk } = await place.open(DASH)
    await talk.see(PROMPT)
    talk.type("term both\n")
    await talk.see("ready")
    await talk.see("[pipe p]")
    talk.type("k")
    await talk.see("[key k]done")
  },
  "a terminal inside a program": async (place) => {
    const { talk } = await place.open(DASH)
    await talk.see(PROMPT)
    const text = await talk.command("term inner")
    has(text, "child read 3, foreground 1")
    has(text, "ended by 2")
  },
  "the page hangs up": async (place) => {
    const { talk, ended, close } = await place.open(["/usr/bin/term", "hangup"])
    await talk.see("waiting")
    close()
    same(await ended, { code: 0, signal: 0 })
    same(await place.sh("cat /tmp/hangup"), "signal 1, read 0, write -1\n")
  },
  "the shell passes a hangup on": async (place) => {
    const { talk, ended, close } = await place.open(BASH)
    await talk.see(PROMPT)
    await start(talk, "cat")
    close()
    if ((await Promise.race([ended.then(() => true), sleep(5000)])) !== true)
      throw new Error("the shell did not end")
  },
  "a long listing comes whole": async (place) => {
    const { talk } = await place.open(DASH)
    await talk.see(PROMPT)
    const text = await talk.command("term lines 20000")
    const lines = text.trimEnd().split("\r\n")
    same(
      [lines.length, lines[0]!.slice(0, 11), lines[19999]!.slice(0, 11)],
      [20000, "line 000000", "line 019999"],
    )
  },
  "a shell owns what it makes": async (place) => {
    const { talk, close } = await place.open(BASH)
    await talk.see(PROMPT)
    same(await talk.command("mkdir /work/mine; [ -O /work/mine ] && echo mine"), "mine\r\n")
    close()
  },
  "an editor": async (place) => {
    const { talk } = await place.open(DASH)
    await talk.see(PROMPT)
    talk.type("kilo /tmp/note\n")
    await talk.see("HELP")
    await talk.see(SHOW_CURSOR)
    // It draws the screen once for each key. The arrows come as three bytes each.
    for (const key of ["h", "e", "l", "o", LEFT, "l", RIGHT, "\r", "2"]) {
      talk.type(key)
      await talk.see(SHOW_CURSOR)
    }
    // And once more when the window has another size.
    talk.screen.resize(30, 100)
    await talk.see(SHOW_CURSOR)
    talk.type("\x13")
    await talk.see("bytes written on disk")
    talk.type("\x11")
    await talk.see(PROMPT)
    has(await talk.command("cat /tmp/note"), "hello\r\n2\r\n")
    // It left the terminal as it found it.
    has(await talk.command("echo back"), "back\r\n")
  },
  "a pager": async (place) => {
    const { talk } = await place.open(BASH)
    await talk.see(PROMPT)
    talk.type("seq 1 90 | more\n")
    await talk.see("\n")
    const page = async (): Promise<number> => numbers(await talk.see("--More--")).length
    // The text comes from the pipe and the keys from /dev/tty. The last line of the window says that there is more.
    same(await page(), 23)
    talk.type(" ")
    same(await page(), 23)
    talk.screen.resize(10, 80)
    talk.type(" ")
    same(await page(), 9)
    await press(talk, "\x1a")
    await talk.see(PROMPT)
    has(await talk.command("jobs"), "Stopped")
    talk.type("fg\n")
    await talk.see("more\r\n")
    // Bash gives it the terminal as the shell had set it, and this pager does not set it again. So it reads lines now.
    talk.type("q\n")
    await talk.see(PROMPT)
    has(await talk.command("echo back"), "back\r\n")
  },
  "waiting for many things": async (place) => {
    same(await place.sh("/usr/bin/wait"), "wait: right\n")
  },
  "a circle of sleepers": async (place) => {
    for (const how of ["read", "poll", "epoll"])
      has(await place.sh(`/usr/bin/wait circle 12 300 ${how}`), `12 processes, ${how}:`)
  },
  "sockets on one computer": async (place) => {
    // The next files get numbers that are not their rows.
    same(
      await place.sh(
        "for i in 1 2 3; do echo $i >/tmp/gone; rm /tmp/gone || echo no rm; done; net",
      ),
      "net: right\n",
    )
  },
  "Ctrl-C and Ctrl-Z at a server that waits": async (place) => {
    const { talk } = await place.open(BASH)
    await talk.see(PROMPT)
    talk.type("net accept\n")
    await talk.see("waiting\r\n")
    await press(talk, "\x1a")
    has(await talk.see(PROMPT), "Stopped")
    talk.type("fg\n")
    await talk.see("net accept\r\n")
    await press(talk, "\x03")
    has(await talk.see(PROMPT), "^C")
    has(await talk.command("echo $?"), "130\r\n")
  },
  "watching files": async (place) => {
    same(await place.sh("/usr/bin/watch"), "watch: right\n")
  },
  "many connections, pipes and descriptors": async (place) => {
    same(await place.sh("/usr/bin/many"), "many: right\n")
  },
  "the page watches files": async (place) => {
    await place.sh("mkdir -p /tmp/seen/old; echo x >/tmp/seen/file")
    const heard: Record<string, WatchBatch[]> = { all: [], top: [], file: [] }
    const listen = (name: string, path: string, recursive: boolean): Promise<() => Promise<void>> =>
      place.watch(path, { recursive, onBatch: (batch) => void heard[name]!.push(batch) })
    const ends = [
      await listen("all", "/tmp/seen", true),
      await listen("top", "/tmp/seen", false),
      await listen("file", "/tmp/seen/file", false),
    ]
    await place.sh(
      "cd /tmp/seen; mkdir a; echo x >a/b; watch move a c; echo y >>file; rm -r c; cd /; rm -r /tmp/seen",
    )
    const text = (name: string): string =>
      heard[name]!.map(({ kind, events }) =>
        kind === "events" ? events.map(({ type, name: of }) => `${type} ${of}`).join(",") : kind,
      ).join(",")
    for (
      let tries = 0;
      tries < 200 && !(text("all").endsWith("closed") && text("file").endsWith("closed"));
      tries++
    )
      await sleep(10)
    same(
      text("all"),
      "rename a,rename a/b,change a/b,rename a,rename c,change file,rename c/b,rename c,rename old,rename file,rename null,closed",
    )
    same(
      text("top"),
      "rename a,rename a,rename c,change file,rename c,rename old,rename file,rename null,closed",
    )
    // Its times are not told, but that one of its names has gone is.
    same(text("file"), "change null,change null,rename null,closed")
    for (const end of ends) await end()
  },
  "the page asks about files while programs make some": async (place) => {
    const paths = [
      "/",
      "/tmp",
      "/etc/passwd",
      "/etc/passwd/",
      "/etc/none",
      "/usr/bin/dash",
      "/dev/null",
      TERMINAL,
      "/tmp/asked/link",
      "/tmp/asked/none",
    ]
    await place.sh(
      "mkdir -p /tmp/asked/busy; ln -s /etc/passwd /tmp/asked/link; ln -s none /tmp/asked/none",
    )
    const busy = place.sh(
      "i=0; while [ $i -lt 400 ]; do mkdir /tmp/asked/busy/$i; rmdir /tmp/asked/busy/$i; i=$((i + 1)); done; echo made",
    )
    for (let round = 0; round < 20; round++) {
      for (const path of paths)
        for (const follow of [true, false]) {
          const { typescript, rust = typescript } = await place.facts(path, follow)
          same(`${path} ${sharedFacts(path, rust)}`, `${path} ${sharedFacts(path, typescript)}`)
        }
      await sleep(5)
    }
    same(await busy, "made\n")
    await place.sh("rm -r /tmp/asked")
  },
  "locks on files, and FIFOs": async (place) => {
    same(await place.sh("file"), "file: right\n")
  },
  ...Object.fromEntries(
    Object.entries(WRITERS).map(([name, wanted]): [string, Case] => [
      `two who write: ${name}`,
      async (place) =>
        same(await place.sh(`writers ${name}; writers-threaded ${name}`), wanted + wanted),
    ]),
  ),
  "two who write: threads": async (place) =>
    same(await place.sh("writers-threaded threads"), WRITERS.short),
  ...NETWORK_CASES,
  "a long paste comes whole": async (place) => {
    const { talk } = await place.open(DASH)
    await talk.see(PROMPT)
    talk.type("cat > /tmp/pasted\n")
    await talk.see("\n")
    const line = `${"0123456789".repeat(10)}\n`
    talk.type(line.repeat(5000))
    talk.type("\x04")
    await talk.see(PROMPT)
    has(await talk.command("wc -c < /tmp/pasted"), String(line.length * 5000))
  },
}

export interface Verdict {
  readonly name: string
  readonly ms: number
  readonly error?: string
}
/** `wanted`: parts of names, or `1/4` for every fourth case from the second on, or `20x` first to run them that often. */
export async function runCases(
  place: Place,
  wanted: readonly string[] = [],
  onVerdict: (verdict: Verdict) => void = () => {},
): Promise<Verdict[]> {
  const verdicts: Verdict[] = []
  const times = Number(/^(\d+)x$/.exec(wanted[0] ?? "")?.[1] ?? 0)
  if (times > 0) {
    for (let i = 0; i < times; i++)
      verdicts.push(...(await runCases(place, wanted.slice(1), onVerdict)))
    return verdicts
  }
  const [, first, every] = /^(\d+)\/(\d+)$/.exec(wanted[0] ?? "") ?? []
  for (const [index, [name, run]] of Object.entries(CASES).entries()) {
    if (
      every
        ? index % Number(every) !== Number(first)
        : wanted.length > 0 && !wanted.some((each) => name.includes(each))
    )
      continue
    const started = performance.now()
    const opened: Awaited<ReturnType<Place["open"]>>[] = []
    const open: Place["open"] = async (...plan) => {
      opened.push(await place.open(...plan))
      return opened.at(-1)!
    }
    const error = await run({ ...place, open }).then(
      () => undefined,
      (reason: unknown) => String(reason),
    )
    const ms = Math.round(performance.now() - started)
    // A window that is closed ends what still runs in it. Where every program has a Worker, the next case needs those.
    for (const { close } of opened) close()
    await Promise.race([Promise.all(opened.map(({ ended }) => ended)), sleep(ENDS_WITHIN_MS)])
    verdicts.push({ name, ms, ...(error !== undefined && { error }) })
    onVerdict(verdicts.at(-1)!)
  }
  return verdicts
}
