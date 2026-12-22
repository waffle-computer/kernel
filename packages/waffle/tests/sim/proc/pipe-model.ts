import { ProcessExitKind, type ProcessExit } from "../../../proc/types.js"
import type { CommandModel } from "./command-model.ts"
import { PipeCheck, PipeWitness } from "./pipe-checks.ts"
import { peerName, Role, Told, type Line, type PipeRound } from "./pipe-plan.ts"
import { BrokenPromise } from "./promises.ts"

type LineOf<T extends Line["told"]> = Extract<Line, { readonly told: T }>
type WriterLine = LineOf<typeof Told.WROTE | typeof Told.BROKEN>
type ReaderLine = LineOf<typeof Told.END_OF_FILE | typeof Told.STOPS>

/** One process at a pipe. */
interface Peer<Last> {
  readonly name: string
  /** What it said last, right before it let go of the pipe. */
  last?: Last
  killed: boolean
}

interface Writer extends Peer<WriterLine> {
  readonly planned: number
}

function isGone({ last, killed }: Peer<unknown>): boolean {
  return last !== undefined || killed
}

function sum(numbers: readonly number[]): number {
  return numbers.reduce((total, number) => total + number, 0)
}

/** All that is known of one pipe. */
class Round {
  readonly writers: readonly Writer[]
  readonly readers: readonly Peer<ReaderLine>[]
  /** The first process let go of its own two ends. */
  isReleased = false
  isOver = false

  constructor(
    readonly index: number,
    plan: PipeRound,
  ) {
    this.writers = plan.writers.map(({ sizes }, at) => {
      return { name: peerName(index, Role.WRITER, at), planned: sum(sizes), killed: false }
    })
    this.readers = plan.readers.map((_, at) => {
      return { name: peerName(index, Role.READER, at), killed: false }
    })
  }

  get peers(): readonly Peer<unknown>[] {
    return (this.writers as readonly Peer<unknown>[]).concat(this.readers)
  }

  canEnd(): boolean {
    return this.isReleased && this.writers.every(isGone)
  }

  canBreak(): boolean {
    return this.isReleased && this.readers.every(isGone)
  }

  /** What the readers got of the writer's bytes. */
  delivered(writer: number): number {
    return sum(this.readers.map(({ last }) => last?.counts[writer] ?? 0))
  }
}

/** Every process at a pipe tells what it did right before it closes its end. */
export class PipeModel implements CommandModel {
  private readonly rounds: readonly Round[]
  private isSignalled = false

  constructor(
    rounds: readonly PipeRound[],
    private readonly witness: (witness: PipeWitness) => void,
  ) {
    this.rounds = rounds.map((round, index) => new Round(index, round))
  }

  get hasRunning(): boolean {
    return this.rounds.some(({ isOver }) => !isOver) && !this.isSignalled
  }

  signalled(): void {
    this.isSignalled = true
  }

  read(value: unknown): void {
    const line = value as Line
    if (line.told === Told.LETS_GO) {
      this.rounds[line.round]!.isReleased = true
      if (line.round > 0) this.witness(PipeWitness.SECOND_PIPE)
      return
    }
    if (line.told === Told.ROUND_OVER) return this.finish(this.rounds[line.round]!)
    if (line.told === Told.KILLING) {
      this.peer(line.who).killed = true
      return
    }
    if (line.told === Told.WROTE || line.told === Told.BROKEN) return this.writerLeaves(line)
    this.readerLeaves(line)
  }

  end(exit: ProcessExit | null | Error): void {
    if (exit instanceof Error)
      throw new BrokenPromise(PipeCheck.END, "the command failed", String(exit))
    const isOver = this.rounds.every((round) => round.isOver)
    const isTrue =
      exit?.kind === ProcessExitKind.EXITED ? isOver && exit.code === 0 : this.isSignalled
    if (!isTrue)
      throw new BrokenPromise(PipeCheck.END, "the command ended otherwise", JSON.stringify(exit))
  }

  private peer(name: string): Peer<unknown> {
    const peer = this.rounds.flatMap(({ peers }) => peers).find((other) => other.name === name)
    if (!peer) throw new BrokenPromise(PipeCheck.END, "nobody started the process", name)
    return peer
  }

  private roundOf(name: string): Round {
    return this.rounds.find(({ peers }) => peers.some((peer) => peer.name === name))!
  }

  private writerLeaves(line: WriterLine): void {
    const round = this.roundOf(line.who)
    const writer = this.peer(line.who) as Writer
    if (line.told === Told.BROKEN && !round.canBreak() && !this.isSignalled)
      throw new BrokenPromise(PipeCheck.BROKEN, "a writer has readers left", line.who)
    if (line.told === Told.BROKEN) this.witnessBreak(round)
    writer.last = line
  }

  private witnessBreak({ readers }: Round): void {
    if (readers.some(({ killed }) => killed)) this.witness(PipeWitness.KILLED_READER)
    if (readers.some(({ last }) => last?.told === Told.STOPS))
      this.witness(PipeWitness.STOPPED_READER)
  }

  private readerLeaves(line: ReaderLine): void {
    const round = this.roundOf(line.who)
    if (line.told === Told.END_OF_FILE && !round.canEnd() && !this.isSignalled)
      throw new BrokenPromise(PipeCheck.END_OF_FILE, "a reader has writers left", line.who)
    if (round.readers.length === 1 && !line.inOrder)
      throw new BrokenPromise(PipeCheck.DATA, "bytes came out of order", line.who)
    this.peer(line.who).last = line
  }

  /** Everybody at this pipe has ended. */
  private finish(round: Round): void {
    round.isOver = true
    const silent = round.peers.find((peer) => !isGone(peer))
    if (silent && !this.isSignalled)
      throw new BrokenPromise(PipeCheck.END, "a process ended without a word", silent.name)
    for (const [index, writer] of round.writers.entries()) this.compare(round, index, writer)
    this.witnessDelivery(round)
  }

  private compare(round: Round, index: number, writer: Writer): void {
    const { last, planned, name } = writer
    const delivered = round.delivered(index)
    if (delivered > (last?.bytes ?? planned))
      throw new BrokenPromise(PipeCheck.DATA, "readers got more than was written", name)
    const isDrained = round.readers.some((reader) => reader.last?.told === Told.END_OF_FILE)
    // What a killed reader took is not known.
    const isKnown = round.readers.every((reader) => reader.last !== undefined)
    // A signal for the whole command can end a reader at any time.
    if (this.isSignalled) return
    if (last && isDrained && isKnown && delivered < last.bytes)
      throw new BrokenPromise(
        PipeCheck.DATA,
        "bytes are lost",
        `${name}: ${last.bytes - delivered}`,
      )
  }

  private witnessDelivery({ readers, writers }: Round): void {
    const totals = readers.map(({ last }) => sum(last?.counts ?? []))
    if (totals.filter((total) => total > 0).length > 1) this.witness(PipeWitness.SHARED)
    const isLeftBehind = writers.some(({ killed, last }, index) => {
      return killed && !last && readers.some((reader) => reader.last?.counts[index])
    })
    if (isLeftBehind) this.witness(PipeWitness.KILLED_WRITER)
  }
}
