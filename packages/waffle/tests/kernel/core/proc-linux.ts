/**
 * What Linux says in `/proc` and TypeScript did not. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/proc-linux.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import { Errno, G, P, type Task } from "../core.ts"
import { OTHER, stopClock } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Case, childOf, type Findings, runCases, thread } from "./findings.ts"
import { asText } from "./proc-scene.ts"
import { BUFFER, Program } from "./program.ts"
import { chooseCore } from "./version.ts"

const ROOM = 4096
/** Permission bits, without the kind of file. */
const BITS = 0o7777
const ARGUMENTS = new TextEncoder().encode("look\0around\0")

/** A process that looks, and others that it can look at. */
class Look {
  readonly h = new Hand(false)
  readonly program: Program
  constructor(private readonly f: Findings) {
    this.h.addProc()
    this.program = new Program(this.h)
    this.h.world.kernel.beFirst(0)
  }
  /** A child in another Worker, which has begun a program. */
  child(): Task {
    const child = childOf(this.h, this.h.task, OTHER)
    this.h.world.kernel.commands.runs(child.slot, "look", ARGUMENTS, "/bin/look")
    return child
  }
  end(child: Task): void {
    this.h.world.kernel.end(child.slot, 0)
  }
  collect(child: Task): void {
    this.f.equal("waitid", this.program.waitid(WaitId.PID, child.pid, WaitOption.EXITED), 0)
  }
  open(path: string, how = {}): number {
    const fd = this.h.open(path, how)
    this.f.isTrue(`open ${path}: ${fd}`, fd >= 0)
    return fd
  }
  /** Up to so many bytes from the position on. */
  read(fd: number, bytes = ROOM): string {
    this.program.list([BUFFER, bytes])
    this.f.equal(`read of ${fd}`, this.program.read(fd), 0)
    return asText(this.program.bytes.slice(BUFFER, BUFFER + (this.program.moved ?? 0)))
  }
  text(path: string): string {
    const fd = this.open(path)
    const text = this.read(fd)
    this.f.equal(`close ${path}`, this.program.close(fd), 0)
    return text
  }
  links(path: string): number {
    this.f.equal(`stat ${path}`, this.program.stat(path), 0)
    return this.program.told.links
  }
  /** Writes a text into a file. Answers the errno. */
  write(fd: number, text: string): number | undefined {
    const { program } = this
    program.bytes.set(new TextEncoder().encode(text), BUFFER)
    program.list([BUFFER, text.length])
    return program.write(fd)
  }
}

const cases: Readonly<Record<string, Case>> = {
  "a process that has ended has an empty cmdline"(f) {
    const look = new Look(f)
    const child = look.child()
    const path = `/proc/${child.pid}/cmdline`
    const before = look.open(path)
    f.equal("before", look.text(path), asText(ARGUMENTS))
    look.end(child)
    f.equal("the path", look.text(path), "")
    f.equal("a file that was open", look.read(before), "")
    look.collect(child)
    f.equal("stat afterwards", look.program.stat(path), Errno.NOENT)
    f.isWhole(look.h)
  },
  "a thread has a directory under its own number"(f) {
    const look = new Look(f)
    const child = look.child()
    const row = thread(look.h, child, true)
    const { kernel } = look.h.world
    const number = kernel.proc(row, P.Pid)
    f.isTrue("it has the number of its process", number !== child.pid)
    f.equal("the arguments", look.text(`/proc/${number}/cmdline`), asText(ARGUMENTS))
    const status = look.text(`/proc/${number}/status`)
    f.isTrue(
      `whom it is about: ${status}`,
      status.includes(`\nTgid:\t${child.pid}\nPid:\t${number}\n`),
    )
    f.isTrue("its number in stat", look.text(`/proc/${number}/stat`).startsWith(`${number} (look)`))
    for (const thread of [number, child.pid])
      f.equal(`the thread ${thread}`, look.program.stat(`/proc/${number}/task/${thread}`), 0)
    f.equal("a stranger", look.program.stat(`/proc/${number}/task/${look.h.task.pid}`), Errno.NOENT)
    f.equal("a file of threads", look.program.stat(`/proc/${number}/none`), Errno.NOENT)
    f.isWhole(look.h)
  },
  "the directory of the threads has a link for each"(f) {
    const look = new Look(f)
    const child = look.child()
    const path = `/proc/${child.pid}/task`
    for (const threads of [1, 2, 3]) {
      f.equal(`links with ${threads}`, look.links(path), 2 + threads)
      thread(look.h, child, true)
    }
    f.equal("links of the process's directory", look.links(`/proc/${child.pid}`), 2)
  },
  "the settings have directories with one link"(f) {
    const look = new Look(f)
    for (const path of ["/proc/sys", "/proc/sys/kernel"]) f.equal(path, look.links(path), 1)
  },
  "root can write the highest number of a process as it is, and no other"(f) {
    const look = new Look(f)
    const path = "/proc/sys/kernel/pid_max"
    f.equal("stat", look.program.stat(path), 0)
    f.equal("its mode", look.program.told.mode & BITS, 0o644)
    const most = look.text(path).trimEnd()
    look.h.as(0)
    const fd = look.open(path, { write: true })
    for (const text of [most, `${most}\n`]) f.equal(`write ${text}`, look.write(fd, text), 0)
    const others = ["", "\n", "1", `${most}0`, `${most}\n\n`, `${most} x`, "x", "-1", "9999999999"]
    for (const text of others.slice(1))
      f.equal(`write ${JSON.stringify(text)}`, look.write(fd, text), Errno.INVAL)
    look.h.as(1)
    f.equal("somebody else", look.h.open(path, { write: true }), -Errno.ACCES)
  },
  "the process that began last counts when it is gone"(f) {
    const look = new Look(f)
    const newest = (): number => Number(look.text("/proc/loadavg").trimEnd().split(" ").at(-1))
    const begun = (): number => Number(/^processes (\d+)$/m.exec(look.text("/proc/stat"))![1])
    const child = look.child()
    f.equal("while it runs", newest(), child.pid)
    const count = begun()
    look.end(child)
    look.collect(child)
    f.equal("when it is collected", newest(), child.pid)
    f.equal("how many began", begun(), count)
  },
  "a text that somebody has begun to read outlives its process"(f) {
    const look = new Look(f)
    const child = look.child()
    const path = `/proc/${child.pid}/status`
    const whole = look.text(path)
    const fd = look.open(path)
    const { words } = look.h.world.kernel
    const blocks = words[G.Blocks]!
    const first = look.read(fd, 10)
    look.end(child)
    look.collect(child)
    f.equal("all of it", first + look.read(fd), whole)
    f.equal("a read at the end", look.read(fd), "")
    f.equal("blocks", words[G.Blocks], blocks)
    f.isWhole(look.h)
  },
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
const isOld = coreNamed(process.env.LAB_CORE) === Core.TYPESCRIPT
await runCases(cases, () => isOld)
