/** The calls of number 1 of a sandbox, for what the test itself has to make or to know. */
import { Call } from "./call.ts"
import { At, O, Sys } from "./numbers.ts"
import { LEFT, OBSERVER, type Sandbox, WAITS } from "./sandbox.ts"

/** Where it gets results, behind the texts that it passes. */
const FAR = 65536
export const MOST = 65536

/** An argument, or `null` for the address of the next text. */
type Arg = number | null

export class Observer {
  /** Where a call may write up to `MOST` bytes. */
  readonly out: number
  constructor(
    private readonly sandbox: Pick<
      Sandbox,
      "addressOf" | "put" | "get" | "call" | "finishObserver"
    >,
  ) {
    this.out = sandbox.addressOf(OBSERVER.process, FAR)
  }
  /** What the call has returned. This one has to work. */
  sys(number: number, texts: readonly string[], ...args: readonly Arg[]): number {
    const answer = this.tried(number, texts, ...args)
    if (answer < 0) throw new Error(`call ${number} with ${texts.join(", ")} on Linux: ${answer}`)
    return answer
  }
  tried(number: number, texts: readonly string[], ...args: readonly Arg[]): number {
    const call = new Call(this.sandbox, OBSERVER, new Uint8Array(0))
    const places = texts.map((text) =>
      call.give(Uint8Array.from(`${text}\0`, (letter) => letter.charCodeAt(0))),
    )
    const all = args.map((arg) => arg ?? places.shift()!)
    const answer = this.sandbox.call(OBSERVER, number, ...all)
    if (answer === LEFT) throw new Error(`Linux observer exited during call ${number}`)
    return Number(answer === WAITS ? this.sandbox.finishObserver(number) : answer)
  }
  /** What the last call wrote to `out`. */
  told(length: number): Uint8Array {
    return this.sandbox.get(OBSERVER.process, FAR, length)
  }
  /** Words of 64 bits at `out`. */
  give(...words: readonly bigint[]): void {
    this.sandbox.put(OBSERVER.process, FAR, new Uint8Array(BigInt64Array.from(words).buffer))
  }
  write(path: string, bytes: Uint8Array): void {
    const fd = this.sys(Sys.OPENAT, [path], At.CWD, null, O.CREAT | O.WRONLY | O.TRUNC, 0o600)
    this.sandbox.put(OBSERVER.process, FAR, bytes)
    this.sys(Sys.WRITE, [], fd, this.out, bytes.length)
    this.sys(Sys.CLOSE, [], fd)
  }
}
