/** All kinds of errors that a program can have, made in one event and looked at in a later one. */
const again = (): number => again() + 1

const made = {
  "its own": () => {
    throw new RangeError("too far")
  },
  "of a class": () => {
    throw new Coded("late")
  },
  "made through the constructor of another": () => {
    throw Reflect.construct(new TypeError("first").constructor, ["second"])
  },
  "with a captured stack": () => {
    const error = new Error("captured")
    Error.captureStackTrace(error)
    throw error
  },
  "of the engine": () => (undefined as unknown as { readonly field: unknown }).field,
  "of a full stack": again,
  "of a bad address": () => decodeURIComponent("%"),
  "of bad JSON": () => JSON.parse("{"),
  "of a bad module": () => new WebAssembly.Module(new Uint8Array(3)),
  "of WebAssembly": () => {
    throw new WebAssembly.RuntimeError("trap")
  },
  "of a clone": () => structuredClone(() => {}),
  "of a base64 text": () => atob("*"),
} as const satisfies Record<string, () => unknown>
export type ErrorKind = keyof typeof made
export const kinds = Object.keys(made) as readonly ErrorKind[]

interface Located extends Error {
  readonly sourceURL?: string
  readonly line?: number
}
const kept: Located[] = []

/** As somebody's own class may do it: `name` needs a field that is not there yet while `Error` makes the object. */
class Coded extends Error {
  readonly #code = "CODED"

  override get name(): string {
    return this.#code
  }
}

/** Keeps the error, but no function that was under way when it was made: a collection can find all of them gone. */
export async function keep(kind: ErrorKind): Promise<void> {
  const calls = [() => made[kind](), async () => made[kind]()]
  try {
    calls[0]!()
  } catch (error) {
    kept.push(error as Located)
  }
  try {
    await calls[1]!()
  } catch (error) {
    kept.push(error as Located)
  }
}

/** Each form in which a stack can leave the program. */
function formsOf(error: Located): readonly unknown[] {
  const stack = error.stack ?? "none"
  const places = [error.sourceURL, error.line, Object.getOwnPropertyNames(error).toSorted()]
  return [stack, new TextEncoder().encode(stack), { [stack]: 1 }, stack.length, places]
}
export const look = (): readonly unknown[] =>
  kept.concat(kept.map((error) => structuredClone(error))).map(formsOf)

/** Resolves when it has arrived. */
export function send(): Promise<void> {
  const { port1, port2 } = new MessageChannel()
  port1.postMessage(look())
  return new Promise((resolve) => {
    port2.onmessage = () => resolve()
  })
}

/** What holds in every browser. */
export function identities(): Readonly<Record<string, boolean>> {
  const coded = new Coded("late")
  return {
    "an error has the constructor that made it": new Error("x").constructor === Error,
    "so has one of another kind": new TypeError("x").constructor === TypeError,
    "a TypeError is a kind of Error": Object.getPrototypeOf(TypeError) === Error,
    "a class can need its own fields for its name": coded.name === "CODED",
    "a stack is a text": coded.stack === "CODED: late",
  }
}
export function engineConstructor(): boolean {
  try {
    made["of the engine"]()
  } catch (error) {
    return (error as Error).constructor === TypeError
  }
  return false
}

export function setLimit(limit: number): void {
  Error.stackTraceLimit = limit
}
export function writeStack(text: string): string | undefined {
  const error = new Error("x")
  error.stack = text
  return error.stack
}
