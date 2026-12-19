/**
 * Helpers for tests of shared terminals and their views: read a stream as it comes, share a fake
 * terminal, and connect a view to a registry or a port.
 */
import type { RemoteTerminal, RuntimeView } from "../../vfs/public/types.js"
import { shareTerminal } from "../../vfs/ownership/terminal-share.js"
import { ObservedView } from "../../vfs/ownership/observed-view.js"
import { connectPortView, ViewClient } from "../../vfs/ownership/view-client.js"
import {
  TERMINAL_RESET,
  ViewMessageKind,
  type LeaderMessage,
  type ViewerMessage,
  type ViewLink,
} from "../../vfs/ownership/view-protocol.js"
import { PortViews, type ViewGrants, type ViewRegistry } from "../../vfs/ownership/view-registry.js"
import { FakeTerminal } from "./fake-terminal.js"

const dec = new TextDecoder()

/** Steps a test runs after it ends, last first. */
export type Cleanup = (() => unknown)[]

/** Let queued port messages and tasks run. */
export async function settle(turns = 5): Promise<void> {
  for (let turn = 0; turn < turns; turn++) await new Promise((done) => setTimeout(done, 0))
}

export const isReset = (chunk: Uint8Array): boolean =>
  chunk[0] === TERMINAL_RESET[0] && chunk[1] === TERMINAL_RESET[1]

/** Every chunk a stream yields, read as fast as it comes while `reading` is set. */
export function collect(stream: ReadableStream<Uint8Array>) {
  const chunks: Uint8Array[] = []
  const reader = stream.getReader()
  const state = { reading: true, done: false }
  const wake = { resume: () => {} }
  void (async () => {
    for (;;) {
      if (!state.reading) await new Promise<void>((resume) => (wake.resume = resume))
      const next = await reader.read()
      if (next.done) break
      chunks.push(next.value)
    }
    state.done = true
  })()
  return {
    chunks,
    get text() {
      return chunks.map((chunk) => dec.decode(chunk)).join("")
    },
    get done() {
      return state.done
    },
    pause() {
      state.reading = false
    },
    resume() {
      state.reading = true
      wake.resume()
    },
  }
}

/** A shared terminal whose leader UI reads every chunk at once. */
export function leaderTerminal(cleanup: Cleanup, scrollbackBytes?: number) {
  const terminal = new FakeTerminal()
  const shared = shareTerminal(terminal, scrollbackBytes ? { scrollbackBytes } : {})
  const local = collect(shared.local.output)
  cleanup.push(() => terminal.close())
  return { terminal, shared, local }
}

/** Serve one `createViewPort`-style view of `grants` over a real `MessageChannel`. */
export async function portView(
  cleanup: Cleanup,
  grants: ViewGrants,
  views = new PortViews(),
): Promise<RuntimeView> {
  const channel = new MessageChannel()
  views.servePort(channel.port1, grants, Promise.resolve({ surfaces: [] }))
  const view = await connectPortView(channel.port2, () => {
    throw new Error("No filesystem was granted")
  })
  cleanup.push(() => view.disconnect())
  return view
}

/**
 * A view `registry` serves under `id` over a real `MessageChannel`, with what `grants` answers
 * whenever the registry asks. `viewer` is the viewer's raw port, to send what a client never would.
 */
export function registryView(
  cleanup: Cleanup,
  registry: ViewRegistry,
  grants: () => ViewGrants,
  id = "viewer",
) {
  const channel = new MessageChannel()
  const view = new ObservedView(() => client.disconnect())
  // While held, what the viewer sends waits here, as if still in flight to the leader.
  const flight = { held: false, queue: [] as ViewerMessage[] }
  const viewerLink: ViewLink<ViewerMessage> = {
    post: (message) => {
      if (flight.held) flight.queue.push(message)
      else channel.port2.postMessage(message)
    },
    close: () => channel.port2.close(),
  }
  const client: ViewClient = new ViewClient(viewerLink, {
    terminals: (terminals) => view.terminalsChanged(terminals),
    state: (state) => view.stateChanged(state),
    ended: () => {},
  })
  channel.port2.onmessage = (event: MessageEvent) => client.receive(event.data)
  const traffic = { inputs: 0, detached: false, acknowledgements: [] as number[] }
  const leaderLink: ViewLink<LeaderMessage> = {
    post: (message, transfer = []) => {
      if (message.kind === ViewMessageKind.InputAck) traffic.acknowledgements.push(message.bytes)
      channel.port1.postMessage(message, transfer)
    },
    close: () => channel.port1.close(),
  }
  const receive = registry.attach(id, leaderLink, grants)
  channel.port1.onmessage = (event: MessageEvent<ViewerMessage>) => {
    receive(event.data)
    if (event.data.kind === ViewMessageKind.Input) traffic.inputs++
    if (event.data.kind === ViewMessageKind.Detach) traffic.detached = true
  }
  cleanup.push(() => view.disconnect())
  const hold = () => {
    flight.held = true
  }
  const deliver = () => {
    flight.held = false
    for (const message of flight.queue.splice(0)) channel.port2.postMessage(message)
  }
  return { view, client, viewer: channel.port2, hold, deliver, traffic }
}

export function only(view: RuntimeView): RemoteTerminal {
  if (view.terminals.length !== 1)
    throw new Error(`Expected one terminal, saw ${view.terminals.length}`)
  return view.terminals[0]!
}
