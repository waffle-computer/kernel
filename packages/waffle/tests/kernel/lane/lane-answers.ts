/** The kernel's end of a lane for `lane-end.test.ts`: before each answer the program's signal handler runs, and each call moves all of its bytes. */
import { BLOCK } from "../../../kernel/abi/calls.ts"
import {
  L,
  type LaneBuffers,
  Reply,
  Special,
  Turn,
  WINDOW_START,
} from "../../../kernel/lane/layout.ts"

/** `texts` gets the first byte of each call, and each byte that is read is `answered`. */
export interface Answering {
  readonly lane: LaneBuffers
  readonly texts: Uint8Array<SharedArrayBuffer>
  readonly answered: number
}

self.onmessage = ({ data: { lane, texts, answered } }: MessageEvent<Answering>) => {
  const words = new Int32Array(lane.control)
  const view = new DataView(lane.window)
  const answer = (reply: Reply): void => {
    words[L.Reply] = reply
    Atomics.store(words, L.Turn, Turn.Program)
    Atomics.notify(words, L.Turn)
  }
  postMessage("ready")
  for (let calls = 0; ;) {
    // The program rings a bell for the kernel's end, and nobody wakes this word. So look again after a millisecond.
    while (Atomics.load(words, L.Turn) !== Turn.Kernel) Atomics.wait(words, L.Turn, Turn.Program, 1)
    if (words[L.Import] !== Special.Handled) {
      // The call has not been made yet.
      words[L.Result] = BLOCK
      answer(Reply.Handle)
      continue
    }
    const iov = WINDOW_START + 8
    const [at, length] = [view.getUint32(iov, true), view.getUint32(iov + 4, true)]
    texts[calls++] = view.getUint8(at)
    new Uint8Array(lane.window).fill(answered, at, at + length)
    view.setUint32(WINDOW_START, length, true)
    words[L.Result] = 0
    answer(Reply.Done)
  }
}
