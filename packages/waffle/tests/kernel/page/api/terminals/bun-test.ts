/** The little of `bun:test` that tests need which run in a page. */
type Work = () => unknown
interface Registered {
  readonly name: string
  readonly run: () => Promise<void>
}
type Wrong = (new (...given: never[]) => Error) | string

const cleaners: Work[] = []
export const registered: Registered[] = []

export function test(name: string, work: Work): void {
  const run = async (): Promise<void> => {
    try {
      await work()
    } finally {
      for (const clean of cleaners) await clean()
    }
  }
  registered.push({ name, run })
}
export const afterEach = (work: Work): void => void cleaners.push(work)

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null
/** Whether `got` has everything that `wanted` has. */
const matches = (got: unknown, wanted: unknown): boolean =>
  isObject(wanted)
    ? isObject(got) && Object.keys(wanted).every((key) => matches(got[key], wanted[key]))
    : Object.is(got, wanted)
const equals = (got: unknown, wanted: unknown): boolean =>
  matches(got, wanted) && matches(wanted, got)
const isWrongAs = (error: unknown, wanted: Wrong): boolean =>
  typeof wanted === "string"
    ? error instanceof Error && error.message.includes(wanted)
    : error instanceof wanted

function check(isRight: boolean, got: unknown, wanted: unknown): void {
  if (isRight) return
  const text = (value: unknown): string =>
    value instanceof Error || typeof value === "function" ? String(value) : JSON.stringify(value)
  throw new Error(`got ${text(got)}, not ${text(wanted)}`)
}
const NOTHING = "no error"
async function failureOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work
    return NOTHING
  } catch (error) {
    return error
  }
}
function thrownBy(work: Work): unknown {
  try {
    work()
    return NOTHING
  } catch (error) {
    return error
  }
}
export const expect = (got: unknown) => ({
  toBe: (wanted: unknown) => check(Object.is(got, wanted), got, wanted),
  toBeNull: () => check(got === null, got, null),
  toEqual: (wanted: unknown) => check(equals(got, wanted), got, wanted),
  toMatchObject: (wanted: unknown) => check(matches(got, wanted), got, wanted),
  toThrow(wanted: Wrong): void {
    const error = thrownBy(got as Work)
    check(isWrongAs(error, wanted), error, wanted)
  },
  rejects: {
    async toThrow(wanted: Wrong): Promise<void> {
      const error = await failureOf(got as Promise<unknown>)
      check(isWrongAs(error, wanted), error, wanted)
    },
    async toMatchObject(wanted: unknown): Promise<void> {
      const error = await failureOf(got as Promise<unknown>)
      check(matches(error, wanted), error, wanted)
    },
  },
})
