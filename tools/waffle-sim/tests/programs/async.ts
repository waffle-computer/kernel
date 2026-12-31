/** Rejections, deep microtask chains and timers. */
let kept: Promise<unknown> | undefined

export function rejectAndCatch(): void {
  const failing = Promise.reject(new Error("caught at once"))
  failing.catch(() => undefined)
}

export function rejectAndKeep(): void {
  kept = Promise.reject(new Error("caught too late"))
}

export function catchKept(): void {
  kept?.catch(() => undefined)
}

/** Resolves after `depth` microtasks, each queued by the one before. */
export async function deepChain(depth: number): Promise<number> {
  let reached = 0
  for (; reached < depth; reached += 1) await undefined
  return reached
}

export function throwInTimer(): Promise<void> {
  return new Promise(() => {
    setTimeout(() => {
      throw new Error("thrown by a timer")
    }, 5)
  })
}

export function sleep(ms: number): Promise<number> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(performance.now()), ms)
  })
}

export function neverSettles(): Promise<void> {
  return new Promise(() => undefined)
}

/** The virtual times a repeating timer fired at, then stopped. */
export function intervals(ms: number, count: number): Promise<readonly number[]> {
  const fired: number[] = []
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      fired.push(performance.now())
      if (fired.length < count) return
      clearInterval(timer)
      resolve(fired)
    }, ms)
  })
}

export async function abortAfter(ms: number) {
  const signal = AbortSignal.any([AbortSignal.timeout(ms), new AbortController().signal])
  const before = signal.aborted
  await new Promise((resolve) => {
    signal.addEventListener("abort", resolve)
  })
  return { before, at: performance.now(), reason: (signal.reason as DOMException).name }
}

/** Joins a signal whose own listener leads back to what could abort it. */
export function joinInCircle(ran: () => void): void {
  const controller = new AbortController()
  const joined = AbortSignal.any([controller.signal])
  const heard = () => {
    ran()
    return controller
  }
  joined.addEventListener("abort", heard)
  joined.addEventListener("abort", heard, { capture: true })
  joined.onabort = heard
}

/** Leaves a pipe that a joined signal could still stop, and that signal with a `reason` of its own. */
export function pipeUntilJoined(ran: (what: string) => void): void {
  const controller = new AbortController()
  const joined = AbortSignal.any([controller.signal])
  joined.onabort = () => ran("onabort")
  Object.defineProperty(joined, "reason", { get: () => ran("reason") })
  new ReadableStream({ cancel: () => ran("cancel") })
    .pipeTo(new DecompressionStream("gzip").writable, { signal: joined })
    .catch(() => ran("caught"))
}

/** The engine looks at each signal before it asks for the next. */
export function joinWrong(ran: () => void): string {
  function* signals() {
    yield 1
    ran()
  }
  try {
    AbortSignal.any(signals() as Iterable<unknown> as AbortSignal[])
  } catch (error) {
    return (error as Error).name
  }
  return "nothing"
}

/** Runs what the host hands in, such as one of its own timers, then uses the simulation. */
export function resumeFrom(hostTask: (resume: () => void) => void): void {
  hostTask(() => {
    setTimeout(() => undefined, 1)
  })
}

/** Goes on after `cut` ends the page, as code that catches every error does. */
export function outlive(cut: () => void, effects: string[]): Promise<void> {
  cut()
  try {
    setTimeout(() => effects.push("timer"), 1)
  } catch (error) {
    effects.push((error as Error).name)
  }
  return Promise.reject(new Error("nobody is left to hear this"))
}
