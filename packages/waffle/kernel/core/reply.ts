/** Two numbers that a call of the module answers in one, as `Reply` in `crates/kernel/abi`. */
const HALF = 32
/** The first is one of `Answer` or a negative errno. */
export const answerOf = (reply: bigint): number => Number(reply >> BigInt(HALF))
/** The other is what comes with it. */
export const valueOf = (reply: bigint): number => Number(BigInt.asUintN(HALF, reply))
/** One that has only the first, or is a small result that comes with `DONE`. */
export const replyOf = (answer: number): bigint =>
  answer < 0 ? BigInt(answer) << BigInt(HALF) : BigInt(answer)
