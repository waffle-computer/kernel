/**
 * A stream that lets go of its source at the end. WebKit never frees a stream whose source leads back to it, not even after the
 * stream has ended, and with it all that the source holds: for a terminal, the shared memory and a Worker of its runtime.
 */
type Bytes = Uint8Array<ArrayBuffer>
export interface OutletSource {
  start(controller: ReadableStreamDefaultController<Uint8Array>): void
  pull(): void | Promise<void>
  cancel(): void
}
export interface Outlet {
  readonly output: ReadableStream<Bytes>
  /** Nothing is asked of the source from now on. What is in the output already can still be read. */
  letGo(): void
}
interface Box {
  source: OutletSource | undefined
}

/** So many pieces wait in the output. With 0, nothing is taken from the source before somebody wants it. */
export function outletOf(source: OutletSource, highWaterMark: number): Outlet {
  const box: Box = { source }
  return { output: outputOf(box, highWaterMark), letGo: () => void (box.source = undefined) }
}
/** All that the stream holds is the box. */
const outputOf = (box: Box, highWaterMark: number): ReadableStream<Bytes> =>
  new ReadableStream(
    {
      start: (controller) => box.source?.start(controller),
      pull: () => box.source?.pull(),
      cancel: () => box.source?.cancel(),
    },
    { highWaterMark },
  )
