/**
 * A stream that lets go of its source at the end. WebKit never frees a stream whose source leads back to it, not even after the
 * stream has ended, and with it all that the source holds: for a terminal, the shared memory and a Worker of its runtime.
 */
type Bytes = Uint8Array<ArrayBuffer>
export interface OutletSource<T> {
  start(controller: ReadableStreamDefaultController<T>): void
  pull(): void | Promise<void>
  cancel(): void
}
export interface Outlet<T = Bytes> {
  readonly output: ReadableStream<T>
  /** Nothing is asked of the source from now on. What is in the output already can still be read. */
  letGo(): void
}
interface Box<T> {
  source: OutletSource<T> | undefined
}

/** So many pieces wait in the output. With 0, nothing is taken from the source before somebody wants it. */
export function outletOf<T = Bytes>(source: OutletSource<T>, highWaterMark: number): Outlet<T> {
  const box: Box<T> = { source }
  return { output: outputOf(box, highWaterMark), letGo: () => void (box.source = undefined) }
}
/** All that the stream holds is the box. */
const outputOf = <T>(box: Box<T>, highWaterMark: number): ReadableStream<T> =>
  new ReadableStream(
    {
      start: (controller) => box.source?.start(controller),
      pull: () => box.source?.pull(),
      cancel: () => box.source?.cancel(),
    },
    { highWaterMark },
  )
