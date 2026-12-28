/**
 * Plays a program behind a lane that writes into the bell all the time, for `lane-harm.test.ts`. It ends by itself once `stop` says so.
 * When only `terminate()` ended it, the test hung twice in Bun: a Worker computed for over an hour, and the main thread waited.
 */
export interface Writes {
  readonly bell: Int32Array
  /** Not zero: it has to end. */
  readonly stop: Int32Array
}
onmessage = ({ data: { bell, stop } }: MessageEvent<Writes>) => {
  while (Atomics.load(stop, 0) === 0) bell.fill(0)
  postMessage("ended")
}
