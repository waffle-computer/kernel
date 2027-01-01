/** Errors of many kinds, made in one event and looked at in a later one. */

/** Its only function `trap` runs into the instruction `unreachable`. */
const TRAP = Uint8Array.from(
  [
    [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    [0x01, 0x04, 0x01, 0x60, 0x00, 0x00],
    [0x03, 0x02, 0x01, 0x00],
    [0x07, 0x08, 0x01, 0x04, 0x74, 0x72, 0x61, 0x70, 0x00, 0x00],
    [0x0a, 0x05, 0x01, 0x03, 0x00, 0x00, 0x0b],
  ].flat(),
)
// Made here, so that a module that does not load is no error of a trap.
const { trap } = new WebAssembly.Instance(new WebAssembly.Module(TRAP)).exports as {
  readonly trap: () => void
}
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
    throw new WebAssembly.RuntimeError("made by hand")
  },
  "of a trap": trap,
  "of a clone": () => structuredClone(() => {}),
  "of a base64 text": () => atob("*"),
} as const satisfies Record<string, () => unknown>
export type ErrorKind = keyof typeof made
export const kinds = Object.keys(made) as readonly ErrorKind[]

interface Located extends Error {
  readonly sourceURL?: string
  readonly line?: number
  readonly column?: number
}
const kept: Located[] = []

/** As somebody's own class may do it: `name` needs a field that is not there yet while `Error` makes the object. */
class Coded extends Error {
  readonly #code = "CODED"

  override get name(): string {
    return this.#code
  }
}

/** What a kind leaves behind: one error from a call and one from a rejected promise. */
export const LEFT = 2

/** Keeps the errors, but not the two functions around the one that fails, so that a collection can find these gone. */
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

/** Each form in which a stack can leave the program, and all that an engine may say of a place. */
function formsOf(error: Located) {
  const stack = error.stack ?? "none"
  return {
    stack,
    forms: [new TextEncoder().encode(stack), { [stack]: 1 }, stack.length],
    places: [error.sourceURL, error.line, error.column],
    names: Object.getOwnPropertyNames(error).toSorted(),
  }
}
export const look = () => ({
  errors: kept.map(formsOf),
  clones: kept.map((error) => structuredClone(error)).map(formsOf),
})

export type Left = ReturnType<typeof look>

/** Resolves when it has arrived. */
export function send(): Promise<void> {
  const { port1, port2 } = new MessageChannel()
  port1.postMessage(look())
  return new Promise((resolve) => {
    port2.onmessage = () => resolve()
  })
}

/** What holds in every browser, but for the last one: there a stack has more than that line, or not even that. */
export function identities(): Readonly<Record<string, boolean>> {
  const coded = new Coded("late")
  return {
    "an error has the constructor that made it": new Error("x").constructor === Error,
    "so has one of another kind": new TypeError("x").constructor === TypeError,
    "a TypeError is a kind of Error": Object.getPrototypeOf(TypeError) === Error,
    "a class can need its own fields for its name": coded.name === "CODED",
    "without frames a stack is the name and the message": coded.stack === "CODED: late",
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
