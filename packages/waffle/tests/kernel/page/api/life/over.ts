/** What a page makes and ends, and what has to go from its memory then. For the suite `page-life`, which asks for a collection. */
import { shareTerminal } from "../../../../../kernel/page/api/tabs/terminals/shared.ts"
import { Remote } from "../../../../../kernel/page/api/tabs/terminals/remote.ts"
import type { BootedTerminal } from "../../../../../kernel/page/types/terminals.ts"
import type { PreviewServer } from "../../../../../preview/index.ts"
import { createPreviewHostRelay } from "../../../../../preview/preview-host.ts"
import { Place } from "../case.ts"

/** Answers something that only this one held, and forgets everything itself. */
type Ends = () => Promise<object>

/** Its shared memory. */
async function runtimeEnds(use: (place: Place) => unknown): Promise<object> {
  const place = new Place()
  const { runtime } = place
  use(place)
  await place.sh("true")
  const memory = place.files.w.buffer
  await runtime.dispose()
  return memory
}
async function remoteEnds(): Promise<object> {
  const said: unknown[] = []
  const say = (message: unknown): void => void said.push(message)
  const remote = new Remote(
    { copy: 1, id: "one", title: "", isWritable: true },
    undefined,
    say,
    () => {},
  )
  remote.begin(1)
  const read = remote.output.getReader().read()
  remote.end()
  await read
  return say
}
/** The page reads a terminal that others may show, until it ends. */
async function sharedEnds(): Promise<object> {
  const terminal: BootedTerminal = {
    output: new Response("the last words").body!,
    ready: Promise.resolve({ slavePath: "/dev/pts/0", generation: 1 }),
    write: () => 0,
    writable: () => Promise.resolve(),
    resize: () => {},
    close: () => {},
    closeAndDrain: () => Promise.resolve(),
  }
  await new Response(shareTerminal(terminal).local.output).text()
  return terminal
}
async function responseEnds(): Promise<object> {
  let last: object | undefined
  const server: PreviewServer = {
    connect: () => null,
    request: (_port, _request, sink) => {
      last = sink
      sink.head({ status: 200, statusText: "", headers: [] })
      void sink.data(new Uint8Array(1))
      sink.end()
      return true
    },
  }
  const origin = "https://preview.example.test"
  const host = createPreviewHostRelay(server, "a page", {
    port: 3000,
    origin,
    originPort: () => undefined,
  })
  const response = await host.fetch(host.authorization, new Request(origin))
  await response.arrayBuffer()
  return last!
}

export const OVER = {
  "a runtime without a terminal": () => runtimeEnds(() => {}),
  "a runtime with a terminal": () => runtimeEnds(({ runtime }) => runtime.openTerminal()),
  "a runtime whose terminal was closed before": () =>
    runtimeEnds(({ runtime }) => runtime.openTerminal().close()),
  "a terminal of another tab": remoteEnds,
  "a terminal that other tabs may show": sharedEnds,
  "a response of a preview": responseEnds,
} satisfies Readonly<Record<string, Ends>>
export type Over = keyof typeof OVER
