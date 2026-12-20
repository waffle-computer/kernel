import { SurfaceFlag } from "./protocol.js"

const DEFAULT_SCALE = 1000
const WINDOW_EVENTS = ["resize", "focus", "blur"] as const
const VISIBILITY_EVENT = "visibilitychange"
const PAGEHIDE_EVENT = "pagehide"

interface LiveWindow {
  readonly closed?: boolean
  readonly devicePixelRatio?: number
  readonly ResizeObserver?: typeof ResizeObserver
  addEventListener?(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void
  removeEventListener?(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void
}

interface DocumentHooks {
  readonly elements: Set<HTMLCanvasElement>
  readonly observer: ResizeObserver | undefined
  readonly teardown: () => void
}

export interface ElementSurfaceMetrics {
  readonly width: number
  readonly height: number
  readonly scale: number
  readonly flags: number
}

export interface SurfaceObserversOptions {
  readonly onChange: (elements: ReadonlySet<HTMLCanvasElement>, forceClosed: boolean) => void
}

/** Read geometry, DPR, visibility, and focus from an element's owning document without falling back to host globals for dead foreign windows. */
export function readElementMetrics(
  element: HTMLCanvasElement,
  forceClosed = false,
): ElementSurfaceMetrics {
  const width = element.width
  const height = element.height
  if (forceClosed || element.ownerDocument === null) {
    return { width, height, scale: DEFAULT_SCALE, flags: 0 }
  }
  const doc = element.ownerDocument ?? globalThis.document
  try {
    const view = resolveLiveWindow(doc)
    if (!view) return { width, height, scale: DEFAULT_SCALE, flags: 0 }
    const scale = Math.round((view.devicePixelRatio ?? 1) * DEFAULT_SCALE) || DEFAULT_SCALE
    const visible = doc?.visibilityState === "visible" ? SurfaceFlag.visible : 0
    const focused = safeHasFocus(doc) ? SurfaceFlag.focused : 0
    return { width, height, scale, flags: visible | focused }
  } catch {
    return { width, height, scale: DEFAULT_SCALE, flags: 0 }
  }
}

/** Ref-counted per-document resize, focus, visibility, and foreign `pagehide` observers. */
export class SurfaceObservers {
  readonly #elementDocuments = new WeakMap<HTMLCanvasElement, Document>()
  readonly #documents = new Map<Document, DocumentHooks>()
  readonly #onChange: SurfaceObserversOptions["onChange"]
  #disposed = false

  constructor(options: SurfaceObserversOptions) {
    this.#onChange = options.onChange
  }

  observe(element: HTMLCanvasElement): void {
    if (this.#disposed) return
    if (this.#elementDocuments.has(element)) this.unobserve(element)
    if (element.ownerDocument === null) return
    const doc = element.ownerDocument ?? globalThis.document
    if (!doc) return
    const view = resolveLiveWindow(doc)
    if (!view) return
    let hooks = this.#documents.get(doc)
    if (!hooks) {
      hooks = this.#createHooks(doc, view)
      this.#documents.set(doc, hooks)
    }
    hooks.elements.add(element)
    this.#elementDocuments.set(element, doc)
    observeElementQuietly(hooks.observer, element)
  }

  unobserve(element: HTMLCanvasElement): void {
    const doc = this.#elementDocuments.get(element)
    if (!doc) return
    this.#elementDocuments.delete(element)
    const hooks = this.#documents.get(doc)
    if (!hooks) return
    hooks.elements.delete(element)
    unobserveElementQuietly(hooks.observer, element)
    if (hooks.elements.size > 0) return
    this.#documents.delete(doc)
    hooks.teardown()
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const hooks of this.#documents.values()) {
      for (const element of hooks.elements) this.#elementDocuments.delete(element)
      hooks.elements.clear()
      hooks.teardown()
    }
    this.#documents.clear()
  }

  #createHooks(doc: Document, view: LiveWindow): DocumentHooks {
    const elements = new Set<HTMLCanvasElement>()
    const notify = () => this.#onChange(elements, false)
    const observer = createDocumentResizeObserver(view, notify)
    const isForeign = doc !== globalThis.document
    let tornDown = false
    const teardown = () => {
      if (tornDown) return
      tornDown = true
      disconnectObserverQuietly(observer)
      removeListenersQuietly(doc, view, notify, isForeign ? onPageHide : undefined)
    }
    const onPageHide = () => {
      if (this.#documents.get(doc) !== hooks) return
      this.#documents.delete(doc)
      const affected = new Set(elements)
      for (const element of affected) this.#elementDocuments.delete(element)
      elements.clear()
      teardown()
      this.#onChange(affected, true)
    }
    const hooks: DocumentHooks = { elements, observer, teardown }
    addListenersQuietly(doc, view, notify, isForeign ? onPageHide : undefined)
    return hooks
  }
}

function resolveLiveWindow(doc: Document | undefined): LiveWindow | undefined {
  try {
    return readLiveWindow(doc)
  } catch {
    return undefined
  }
}

function readLiveWindow(doc: Document | undefined): LiveWindow | undefined {
  const view = doc?.defaultView
  if (doc !== undefined && doc !== globalThis.document) {
    return !view || view.closed ? undefined : view
  }
  if (view === null || view?.closed) return undefined
  return view ?? globalThis
}

function safeHasFocus(doc: Document | undefined): boolean {
  if (typeof doc?.hasFocus !== "function") return false
  try {
    return doc.hasFocus()
  } catch {
    return false
  }
}

function createDocumentResizeObserver(
  view: LiveWindow,
  onResize: () => void,
): ResizeObserver | undefined {
  const ObserverCtor = view.ResizeObserver ?? globalThis.ResizeObserver
  if (typeof ObserverCtor !== "function") return undefined
  try {
    return new ObserverCtor(onResize)
  } catch {
    return undefined
  }
}

function addListenersQuietly(
  doc: Document,
  view: LiveWindow,
  notify: () => void,
  onPageHide: (() => void) | undefined,
): void {
  try {
    for (const event of WINDOW_EVENTS) view.addEventListener?.(event, notify)
    doc.addEventListener?.(VISIBILITY_EVENT, notify)
    if (onPageHide) view.addEventListener?.(PAGEHIDE_EVENT, onPageHide, { once: true })
  } catch {
    // Ignore listener registration errors on closing foreign documents.
  }
}

function removeListenersQuietly(
  doc: Document,
  view: LiveWindow,
  notify: () => void,
  onPageHide: (() => void) | undefined,
): void {
  removeWindowListenersQuietly(view, notify, onPageHide)
  removeDocumentListenersQuietly(doc, notify)
}

function removeWindowListenersQuietly(
  view: LiveWindow,
  notify: () => void,
  onPageHide: (() => void) | undefined,
): void {
  try {
    for (const event of WINDOW_EVENTS) view.removeEventListener?.(event, notify)
    if (onPageHide) view.removeEventListener?.(PAGEHIDE_EVENT, onPageHide)
  } catch {
    // Ignore window listener teardown errors on closing foreign documents.
  }
}

function removeDocumentListenersQuietly(doc: Document, notify: () => void): void {
  try {
    doc.removeEventListener?.(VISIBILITY_EVENT, notify)
  } catch {
    // Ignore document listener teardown errors on closing foreign documents.
  }
}

function observeElementQuietly(
  observer: ResizeObserver | undefined,
  element: HTMLCanvasElement,
): void {
  if (!observer) return
  try {
    observer.observe(element)
  } catch {
    // Ignore observer failures on closing or detached foreign elements.
  }
}

function unobserveElementQuietly(
  observer: ResizeObserver | undefined,
  element: HTMLCanvasElement,
): void {
  if (!observer) return
  try {
    observer.unobserve(element)
  } catch {
    // Ignore unobserve failures on closing or detached foreign elements.
  }
}

function disconnectObserverQuietly(observer: ResizeObserver | undefined): void {
  if (!observer) return
  try {
    observer.disconnect()
  } catch {
    // Ignore disconnect failures on closing foreign documents.
  }
}
