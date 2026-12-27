import { expect, test } from "bun:test"
import { readFile, realpath } from "node:fs/promises"
import { basename } from "node:path"
import { crashIn, debuggerFor, mappedIn, placesOf, shorten, stacksOf } from "./stacks.ts"

const MAPPED = mappedIn(
  [
    "7f0000000000-7f0000100000 r--p 00000000 00:1f 12   /opt/web kit/lib/libWeb.so.1",
    "7f0000100000-7f0000900000 r-xp 00100000 00:1f 12   /opt/web kit/lib/libWeb.so.1",
    "7f0001000000-7f0001100000 r-xp 00000000 00:1f 13   /usr/lib/libc.so.6",
    "7f0002000000-7f0002100000 rwxp 00000000 00:00 0",
  ].join("\n"),
)
/** The same three threads. The first one comes twice, as both debuggers are asked for it. lldb begins with one frame of each. */
const GDB = `[New LWP 12]
0x00007f0001000010 in poll () from /usr/lib/libc.so.6

Thread 1 (Thread 0x7f1 (LWP 11) "Web"):
#0  0x00007f0001000010 in poll () from /usr/lib/libc.so.6
#1  0x00007f0000100020 in ?? () from /opt/lib/libWeb.so.1
#2  0x00007f0002000030 in ?? ()
#3  0x00007f0000200000 in Web::main(int, char**) () from /opt/lib/libWeb.so.1

Thread 1 (Thread 0x7f1 (LWP 11) "Web"):
#0  0x00007f0001000010 in poll () from /usr/lib/libc.so.6
(More stack frames follow...)

Thread 2 (Thread 0x7f2 (LWP 12) "Pool A"):
#0  0x00007f0001000010 in poll () from /usr/lib/libc.so.6
#1  0x00007f0000100040 in ?? () from /opt/lib/libWeb.so.1

Thread 3 (Thread 0x7f3 (LWP 13) "Pool B"):
#0  0x00007f0001000010 in poll () from /usr/lib/libc.so.6
#1  0x00007f0000100040 in ?? () from /opt/lib/libWeb.so.1
[Inferior 1 (process 11) detached]`
const LLDB = `(lldb) process attach --pid 11
Process 11 stopped
* thread #1, name = 'Web', stop reason = signal SIGSTOP
    frame #0: 0x00007f0001000010 libc.so.6\`poll + 16
libc.so.6\`poll:
->  0x7f0001000010 <+16>: retq
  thread #2, name = 'Pool A', stop reason = signal SIGSTOP
    frame #0: 0x00007f0001000010 libc.so.6\`poll + 16
  thread #3, name = 'Pool B', stop reason = signal SIGSTOP
    frame #0: 0x00007f0001000010 libc.so.6\`poll + 16
(lldb) thread backtrace -c 40 1
* thread #1, name = 'Web', stop reason = signal SIGSTOP
  * frame #0: 0x00007f0001000010 libc.so.6\`poll + 16
    frame #1: 0x00007f0000100020 libWeb.so.1\`___lldb_unnamed_symbol12 + 4
    frame #2: 0x00007f0002000030
    frame #3: 0x00007f0000200000 libWeb.so.1\`Web::main(int, char**) + 32
(lldb) thread backtrace -c 8 all
* thread #1, name = 'Web', stop reason = signal SIGSTOP
  * frame #0: 0x00007f0001000010 libc.so.6\`poll + 16
  thread #2, name = 'Pool A', stop reason = signal SIGSTOP
    frame #0: 0x00007f0001000010 libc.so.6\`poll + 16
    frame #1: 0x00007f0000100040 libWeb.so.1\`___lldb_unnamed_symbol12 + 36
  thread #3, name = 'Pool B', stop reason = signal SIGSTOP
    frame #0: 0x00007f0001000010 libc.so.6\`poll + 16
    frame #1: 0x00007f0000100040 libWeb.so.1\`___lldb_unnamed_symbol12 + 36
(lldb) quit`
const placesIn = (said: string): string[] =>
  shorten(said, MAPPED).map((stack) => stack.replaceAll(/ \(\)$| \+ \d+$/gm, ""))
const SHORT = [
  `  1 at this place: Web
    libc.so.6+10 poll
    libWeb.so.1+100020
    compiled code
    libWeb.so.1+200000 Web::main(int, char**)`,
  `  2 at this place: Pool A, Pool B
    libc.so.6+10 poll
    libWeb.so.1+100040`,
]

test("both debuggers' stacks name libraries and places that are the same in each run, and each place once", () => {
  expect(placesIn(GDB)).toEqual(SHORT)
  expect(placesIn(LLDB)).toEqual(SHORT)
})
test("a debugger that says nothing of threads gives no stacks", () => {
  expect(shorten("ptrace: Operation not permitted.\nNo threads.", MAPPED)).toEqual([])
})
/** Between the two libraries lies code that a program has compiled, and lldb says only where that begins. */
const CRASHED = `(lldb) target create --core "11.Web"
Core file '/dumps/11.Web' (x86_64) was loaded.
(lldb) thread backtrace -c 40 1
* thread #1, name = 'Pool A', stop reason = signal SIGSEGV: address not mapped to object (fault address: 0x10)
  * frame #0: 0x00007f0000100020 libWeb.so.1\`___lldb_unnamed_symbol12 + 4
    frame #1: 0x00007f0000a00030
    frame #2: 0x00007f0001000010 libc.so.6\`start + 16
(lldb) thread backtrace -c 16 all
* thread #1, name = 'Pool A', stop reason = signal SIGSEGV: address not mapped to object (fault address: 0x10)
  * frame #0: 0x00007f0000100020 libWeb.so.1\`___lldb_unnamed_symbol12 + 4
  thread #2, stop reason = signal 0
    frame #0: 0x00007f0001000010 libc.so.6\`poll + 16
  thread #3, stop reason = signal 0
    frame #0: 0x00007f0001000010 libc.so.6\`poll + 16
(lldb) register read
General Purpose Registers:
       rax = 0x0000000000000000
        r8 = 0x00007f0001000010  libc.so.6\`poll + 16
    rflags = 0x0000000000000202
(lldb) image list -o -f
[  0] 0x00007f0000000000 /opt/web kit/lib/libWeb.so.1
[  1] 0x00007f0000f00000 [vdso](0x00007f0000f00000)
[  2] 0x00007f0001000000 /usr/lib/libc.so.6
(lldb) quit`
const A_FILE = 0x900000
test("a dump says why and where the program crashed", () => {
  expect(crashIn(CRASHED, () => A_FILE).split("\n")).toEqual([
    "signal SIGSEGV: address not mapped to object (fault address: 0x10)",
    "       rax = 0x0000000000000000",
    "        r8 = 0x00007f0001000010  libc.so.6`poll + 16",
    "  1 at this place: Pool A",
    "    libWeb.so.1+100020",
    "    compiled code",
    "    libc.so.6+10 start + 16",
    "  2 at this place: without a name",
    "    libc.so.6+10 poll + 16",
  ])
})
test("a dump that no debugger can read says so", () => {
  const said =
    '(lldb) target create --core "1.Web"\nerror: Unable to find process plug-in for core file'
  expect(crashIn(said, () => A_FILE)).toBe("error: Unable to find process plug-in for core file")
  expect(crashIn("", () => A_FILE)).toBe("the debugger says nothing of it")
})
const ofProcess = (pid: number, what: string): Promise<string> =>
  readFile(`/proc/${pid}/${what}`, "latin1")
test.skipIf(process.platform !== "linux")(
  "a file that a process gets only while the debugger starts has a name in its stacks",
  async () => {
    const child = Bun.spawn(["sh", "-c", "read go; exec sleep 60"], { stdin: "pipe" })
    const program = basename(await realpath(Bun.which("sleep")!))
    /** What a debugger says that comes when the shell has become the other program. */
    const debug = async (): Promise<string> => {
      // Whoever reads the map while the debugger starts has the shell's.
      await ofProcess(child.pid, "maps")
      await child.stdin.write("\n")
      await child.stdin.flush()
      const start = new RegExp(`^([0-9a-f]+)-.*/${program}$`, "m")
      let from: string | undefined
      while (!from) from = start.exec(await ofProcess(child.pid, "maps"))?.[1]
      return `Thread 1 (LWP 1 "sleep"):\n#0  0x${from} in main ()`
    }
    try {
      expect(await placesOf(child.pid, debug())).toEqual([
        `  1 at this place: sleep\n    ${program}+0 main ()`,
      ])
    } finally {
      child.kill("SIGKILL")
      await child.exited
    }
  },
)
/** Until then it may still load its libraries, and a debugger would see it do that. */
async function whenAsleep(pid: number): Promise<void> {
  while (!(await ofProcess(pid, "stat")).includes(") S ")) await Bun.sleep(1)
}
test("a process that asks for its own stacks is not stopped for them", async () => {
  expect(await stacksOf(process.pid)).toBe(`no stacks of ${process.pid}: it is the one that asks`)
})
/** The state of a process that a debugger holds is `t`. */
const isHeld = async (pid: number): Promise<boolean> => /\) t /i.test(await ofProcess(pid, "stat"))
const LIMIT_S = 3
/** `ask` is a debugger that never comes to its end. */
async function endsLate(ask: (pid: number) => readonly string[]): Promise<void> {
  const child = Bun.spawn(["sleep", "60"])
  try {
    await whenAsleep(child.pid)
    expect(await stacksOf(child.pid, ask(child.pid), LIMIT_S)).toMatch(
      /^stacks of |says nothing in 3 s$/,
    )
    while (await isHeld(child.pid)) await Bun.sleep(1)
    expect(child.exitCode).toBeNull()
  } finally {
    child.kill("SIGKILL")
    await child.exited
  }
}
test.skipIf(process.platform !== "linux")(
  "a debugger that hangs is ended, also when it doesn't want to, and what it leaves behind is not waited for",
  () => endsLate(() => ["sh", "-c", "trap '' TERM; setsid sleep 20 & while :; do wait; done"]),
  15_000,
)
// Only there is it known that a debugger is installed and may look into another process.
test.skipIf(process.platform !== "linux" || !process.env.GITHUB_ACTIONS)(
  "in CI there is a debugger that sees where another process waits, and lets it go on",
  async () => {
    const child = Bun.spawn(["sleep", "60"])
    try {
      await whenAsleep(child.pid)
      expect(await stacksOf(child.pid)).toMatch(
        /^stacks of \d+\n  1 at this place: sleep\n    libc\S*\+[0-9a-f]+ \S*nanosleep.*\n    \S/,
      )
      expect(child.exitCode).toBeNull()
    } finally {
      child.kill("SIGKILL")
      await child.exited
    }
  },
  60_000,
)
test.skipIf(process.platform !== "linux" || !process.env.GITHUB_ACTIONS)(
  "in CI the debugger lets a process go on when it hangs itself",
  () =>
    endsLate((pid) =>
      debuggerFor(pid)!.concat(
        Bun.which("gdb") ? ["-ex", "shell sleep 60"] : ["-o", "platform shell sleep 60"],
      ),
    ),
  60_000,
)
