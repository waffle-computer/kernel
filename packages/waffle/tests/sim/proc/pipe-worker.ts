import type { DescriptorTable } from "../../../core/descriptors.js"
import { EAGAIN, EPIPE } from "../../../core/control/errno.js"
import { describeResource } from "../../../core/open-file.js"
import { FILESTAT_GET, POLL, READ, WRITE } from "../../../core/rights.js"
import { PipeEndpoint } from "../../../proc/pipes.js"
import { Signal } from "../../../proc/types.js"
import {
  byteAt,
  JOB,
  peerName,
  Role,
  Told,
  writerOf,
  type Job,
  type Line,
  type PipeRound,
} from "./pipe-plan.js"
import { programWorker, type ProcessCalls } from "./process-calls.js"

/** The number under which a writer or reader finds its end of the pipe. */
const PIPE_FD = 3

type JobOf<R extends Job["role"]> = Extract<Job, { readonly role: R }>
type Peer = JobOf<typeof Role.WRITER> | JobOf<typeof Role.READER>

interface Child {
  readonly pid: number
  readonly peer: Peer
}

function pipeAt(descriptors: DescriptorTable, fd: number): PipeEndpoint {
  const end = descriptors.peek(fd)?.resource
  if (!(end instanceof PipeEndpoint)) throw new Error(`Descriptor ${fd} is no pipe`)
  return end
}

/** A process with one end of a pipe. */
class PipeUser {
  private readonly end: PipeEndpoint

  constructor(private readonly calls: ProcessCalls) {
    this.end = pipeAt(calls.descriptors, PIPE_FD)
  }

  /** How much of `bytes` the pipe took. Less than all of it when nobody reads any more. */
  async write(bytes: Uint8Array<ArrayBuffer>): Promise<number> {
    let written = 0
    while (written < bytes.length) {
      const rest = bytes.subarray(written)
      const taken = await this.block(() => this.end.tryWrite([rest]))
      if (taken === -EPIPE) return written
      if (taken < 0) throw new Error(`The pipe refused a write: ${taken}`)
      written += taken
    }
    return written
  }

  async read(size: number): Promise<Uint8Array> {
    const buffer = new Uint8Array(size)
    const read = await this.block(() => this.end.tryRead([buffer]))
    if (read < 0) throw new Error(`The pipe refused a read: ${read}`)
    return buffer.subarray(0, read)
  }

  async rest(ms: number): Promise<void> {
    if (ms > 0) await this.calls.pause(ms)
  }

  /** Say how it went, and let go of the pipe. */
  async leave(line: Line): Promise<void> {
    await this.calls.tell(line)
    this.calls.descriptors.close(PIPE_FD)
  }

  /** One call that waits as `blockOnPipe` does. */
  private block(operation: () => number): Promise<number> {
    const { image } = this.calls
    return image.until(
      () => {
        image.checkAlive()
        const result = operation()
        return result === -EAGAIN ? undefined : result
      },
      { word: this.end.notification },
    )
  }
}

async function runWriter(pipe: PipeUser, job: JobOf<typeof Role.WRITER>): Promise<void> {
  const { name: who, index, plan } = job
  let bytes = 0
  for (const length of plan.sizes) {
    await pipe.rest(plan.pauseMs)
    const chunk = Uint8Array.from({ length }, (_, at) => byteAt(index, bytes + at))
    const taken = await pipe.write(chunk)
    bytes += taken
    if (taken < length) return pipe.leave({ told: Told.BROKEN, who, bytes })
  }
  await pipe.leave({ told: Told.WROTE, who, bytes })
}

/** How much came from each writer, and whether it came in order. */
class Tally {
  readonly counts: number[]
  inOrder = true

  constructor(writers: number) {
    this.counts = Array.from({ length: writers }, () => 0)
  }

  add(bytes: Uint8Array): void {
    for (const byte of bytes) {
      const writer = writerOf(byte)
      const count = this.counts[writer]
      if (count === undefined) throw new Error(`The pipe has no writer ${writer}`)
      if (byte !== byteAt(writer, count)) this.inOrder = false
      this.counts[writer] = count + 1
    }
  }
}

async function runReader(pipe: PipeUser, job: JobOf<typeof Role.READER>): Promise<void> {
  const { name: who, writers, plan } = job
  const tally = new Tally(writers)
  let total = 0
  for (;;) {
    await pipe.rest(plan.pauseMs)
    const bytes = await pipe.read(plan.size)
    tally.add(bytes)
    total += bytes.length
    const { counts, inOrder } = tally
    if (bytes.length === 0) return pipe.leave({ told: Told.END_OF_FILE, who, counts, inOrder })
    if (total >= (plan.stopsAfter ?? Infinity))
      return pipe.leave({ told: Told.STOPS, who, counts, inOrder })
  }
}

/** The first process: it makes one pipe after the other, and starts whoever uses it. */
class Root {
  constructor(private readonly calls: ProcessCalls) {}

  async run(rounds: readonly PipeRound[]): Promise<void> {
    for (const [index, round] of rounds.entries()) await this.play(index, round)
  }

  private async play(round: number, plan: PipeRound): Promise<void> {
    const { calls } = this
    const [readFd, writeFd] = this.createPipe()
    const children: Child[] = []
    for (const peer of peersOf(round, plan)) {
      const parent = peer.role === Role.READER ? readFd : writeFd
      const pid = await calls.spawn({ [JOB]: JSON.stringify(peer) }, [{ parent, child: PIPE_FD }])
      children.push({ pid, peer })
    }
    if (plan.keepMs > 0) await calls.pause(plan.keepMs)
    await this.tell({ told: Told.LETS_GO, round })
    calls.descriptors.close(readFd)
    calls.descriptors.close(writeFd)
    await this.killSome(children)
    while (await calls.awaitChild());
    await this.tell({ told: Told.ROUND_OVER, round })
  }

  private createPipe(): readonly [number, number] {
    const { client, descriptors } = this.calls
    const [reader, writer] = client.createPipe()
    return descriptors.addPipe(describeResource(reader), describeResource(writer), {
      readBase: READ | FILESTAT_GET | POLL,
      writeBase: WRITE | FILESTAT_GET | POLL,
      cloexec: false,
    })
  }

  private async killSome(children: readonly Child[]): Promise<void> {
    const victims = children
      .flatMap(({ pid, peer }) => {
        const { killAfterMs } = peer.plan
        return killAfterMs === undefined ? [] : [{ pid, who: peer.name, killAfterMs }]
      })
      .toSorted((a, b) => a.killAfterMs - b.killAfterMs)
    let now = 0
    for (const { pid, who, killAfterMs } of victims) {
      if (killAfterMs > now) await this.calls.pause(killAfterMs - now)
      now = killAfterMs
      await this.tell({ told: Told.KILLING, who })
      await this.calls.kill(pid, Signal.SIGKILL)
    }
  }

  private tell(line: Line): Promise<void> {
    return this.calls.tell(line)
  }
}

function peersOf(round: number, plan: PipeRound): readonly Peer[] {
  const { WRITER, READER } = Role
  const writers = plan.writers.map((writer, index): Peer => {
    return { role: WRITER, name: peerName(round, WRITER, index), index, plan: writer }
  })
  const readers = plan.readers.map((reader, index): Peer => {
    const name = peerName(round, READER, index)
    return { role: READER, name, writers: writers.length, plan: reader }
  })
  return plan.readersFirst ? readers.concat(writers) : writers.concat(readers)
}

async function perform(calls: ProcessCalls): Promise<void> {
  const job = JSON.parse(calls.env[JOB]!) as Job
  if (job.role === Role.ROOT) return new Root(calls).run(job.rounds)
  const pipe = new PipeUser(calls)
  await (job.role === Role.WRITER ? runWriter(pipe, job) : runReader(pipe, job))
}

export function preloadImage(): void {}
export function preloadThread(): void {}

export const { bootstrap, bootstrapPreview1, bootstrapObservedPreview1 } = programWorker(
  async (calls) => {
    await perform(calls)
    return 0
  },
)
