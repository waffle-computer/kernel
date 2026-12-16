/**
 * The `RuntimeView` an app keeps. It has no codec or streams of its own, so a page can hand it
 * out before the code that fills it has loaded. See docs/guides/runtime-views.md.
 */
import type {
  JsonValue,
  RemoteTerminal,
  RootedFilesystem,
  RuntimeView,
  SurfaceView,
} from "../public/types.js"

/**
 * A `RuntimeView` that apps keep: the attachments under it come and go, and it reports their
 * terminals and the leader's state. `disconnect` ends it for good.
 */
export class ObservedView implements RuntimeView {
  terminals: readonly RemoteTerminal[] = []
  surfaces: readonly SurfaceView[] = []
  state: JsonValue | undefined
  filesystem?: RootedFilesystem
  onTerminalsChange: ((terminals: readonly RemoteTerminal[]) => void) | undefined
  onStateChange: ((state: JsonValue) => void) | undefined

  constructor(private readonly disconnected: () => void) {}

  disconnect(): void {
    this.disconnected()
  }

  terminalsChanged(terminals: readonly RemoteTerminal[]): void {
    this.terminals = terminals
    notify(this.onTerminalsChange, terminals)
  }

  stateChanged(state: JsonValue): void {
    this.state = state
    notify(this.onStateChange, state)
  }
}

/** Call an app's callback without letting its error break the view. */
function notify<T>(callback: ((value: T) => void) | undefined, value: T): void {
  try {
    callback?.(value)
  } catch (error) {
    queueMicrotask(() => {
      throw error
    })
  }
}
