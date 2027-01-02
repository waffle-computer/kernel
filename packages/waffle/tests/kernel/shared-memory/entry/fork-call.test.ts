/**
 * A program that has a file mapped asks for a child with `fork_call`, right after it has stored something there. The child fills its
 * mappings from the file when it begins, and a signal has stopped the parent just then. So the parent brings nothing any more before
 * the child looks.
 */
import { expect } from "bun:test"
import { P, Signal } from "../../../../kernel/tables/layout.ts"
import { type Image, PAGE } from "../../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../../kernel/worker/suspend-host.ts"
import type { Task } from "../../../../kernel/worker/task/task.ts"
import { auditKernel } from "../../audit/kernel.ts"
import { HostSignals } from "../../host-signals.ts"
import { testReleased } from "../../program-tests.ts"
import { ALL_STEPS_HANG_MS, besideHost, sceneOf } from "../../scene.ts"
import { ENV, run } from "../../worker/driver.ts"
import { storesAndForks } from "../../worker/fork-callers.ts"
import type { MappedFiles } from "../lifetime/files.ts"
import { bootMapped } from "./real-host.ts"

const PROGRAM = "/work/forks"
/** The program's own page, and then room for the first fill, the copy and its twin. */
const PAGES = 4
const [ROOM, COPY, TWIN] = [PAGE, 2 * PAGE, 3 * PAGE]
const STORED = 7

class Stopping extends SuspendHost {
  behind!: MappedFiles
  signals!: HostSignals
  readonly events: string[] = []
  private parent: Task | undefined
  private hasLooked = false

  private tellParent(signal: Signal): void {
    this.signals.kill(this.kernel.proc(this.parent!.slot, P.Pid), signal)
  }
  protected override arrives(image: Image): Promise<void> | undefined {
    if (this.parent) return super.arrives(image)
    this.parent = image.place.seat.proc
    return this.maps(image, this.parent)
  }
  private async maps(image: Image, proc: Task): Promise<void> {
    this.behind.room = ROOM
    await this.behind.map(image, proc, { copy: COPY, twin: TWIN })
    await super.arrives(image)
  }
  protected override beginThread(...given: Parameters<SuspendHost["beginThread"]>) {
    this.events.push("copied")
    this.tellParent(Signal.STOP)
    return super.beginThread(...given)
  }
  protected override departs(image: Image, error: unknown): Promise<void> | undefined {
    // It is asked once more when the child has brought its stores to the files.
    if (image.place.seat.proc !== this.parent && !this.hasLooked) {
      this.hasLooked = true
      this.events.push("the child has looked")
      this.tellParent(Signal.CONT)
    }
    return super.departs(image, error)
  }
  override async forkCall(p: Task, record: number): Promise<number> {
    const answer = await super.forkCall(p, record)
    this.events.push("the parent goes on")
    return answer
  }
}

testReleased(
  "a child finds what its parent has stored just before, also when that is stopped meanwhile",
  async () => {
    const booted = await bootMapped(Stopping)
    const host = booted.host as Stopping
    host.behind = booted.files
    host.signals = new HostSignals((await besideHost(host, host.kernel.worker + 1)).kernel)
    const { root } = await sceneOf(host)
    root.put(PROGRAM, storesAndForks(COPY, STORED, { pages: PAGES }), 0o755)
    const output = { stdout: () => {}, stderr: () => {} }
    const { code, signal } = await run(host, {
      argv: [PROGRAM],
      env: ENV,
      cwd: "/work",
      ...output,
    })
    expect({ events: host.events, found: code, signal }).toEqual({
      events: ["copied", "the child has looked", "the parent goes on"],
      found: STORED,
      signal: 0,
    })
    expect(await host.behind.drained()).toBe(0)
    expect(auditKernel(host.kernel)).toEqual([])
  },
  ALL_STEPS_HANG_MS,
)
