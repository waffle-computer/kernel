/** A process that looks into `/proc`, and others for it to look at. For the scripts of this folder. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { OTHER } from "../world.ts"
import type { Findings } from "./findings.ts"
import { asText, begins, rename } from "./proc-scene.ts"
import { BUFFER, Program } from "./program.ts"
import { childOf } from "./relatives.ts"

export const ROOM = 4096
/** How long the head of each name in a listing is, and where it tells the length of the name. */
const [ENTRY_BYTES, NAME_BYTES_AT] = [24, 16]
export const ARGUMENTS = new TextEncoder().encode("look\0around\0")
export const LOOK = { path: "look", args: ARGUMENTS, name: "/bin/look" }

/** A process that looks, and others that it can look at. */
export class Look {
  readonly h = new Hand(false)
  readonly program: Program
  constructor(private readonly f: Findings) {
    this.h.addProc()
    this.program = new Program(this.h)
    this.h.world.programs.beFirst(0)
  }
  /** A child in another Worker, which has begun a program. */
  child(command = LOOK): Task {
    const child = childOf(this.h, this.h.task, OTHER)
    begins(this.h.other, child.slot, command)
    return child
  }
  end(child: Task): void {
    this.h.other.processes.end(child.slot, 0)
  }
  /** The process that looks gets another name. */
  rename(name: string): void {
    rename(this.h.world, this.h.task, name)
  }
  collect(child: Task): void {
    this.f.equal("waitid", this.program.waitid(WaitId.PID, child.pid, WaitOption.EXITED), 0)
  }
  /** Its last call, and then its parent collects it. */
  ends(child: Task): void {
    this.end(child)
    this.collect(child)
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
    const { moved } = this.program
    if (moved === undefined) throw new Error(`the read of ${fd} does not say how much it moved`)
    return asText(this.program.bytes.slice(BUFFER, BUFFER + moved))
  }
  text(path: string): string {
    const fd = this.open(path)
    const text = this.read(fd)
    this.f.equal(`close ${path}`, this.program.close(fd), 0)
    return text
  }
  /** The names in a directory, without `.` and `..`. */
  names(path: string): string[] {
    const fd = this.open(path)
    const { program } = this
    this.f.equal(`list ${path}`, program.readdir(fd), 0)
    const end = BUFFER + (program.moved ?? 0)
    const names: string[] = []
    for (let at = BUFFER; at < end;) {
      const from = at + ENTRY_BYTES
      at = from + program.view.getUint32(at + NAME_BYTES_AT, true)
      names.push(asText(program.bytes.slice(from, at)))
    }
    this.f.equal(`close ${path}`, program.close(fd), 0)
    return names.filter((name) => name !== "." && name !== "..")
  }
  links(path: string): number {
    this.f.equal(`stat ${path}`, this.program.stat(path), 0)
    return this.program.facts.links
  }
  /** Writes a text into a file. Answers the errno. */
  write(fd: number, text: string): number | undefined {
    const { program } = this
    program.bytes.set(new TextEncoder().encode(text), BUFFER)
    program.list([BUFFER, text.length])
    return program.write(fd)
  }
}
