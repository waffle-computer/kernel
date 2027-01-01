import { expect, jest } from "bun:test"

export const CONNECT_MS = 20

/** With fake timers, let the request reach the carrier before its deadline expires. */
export async function expectConnectTimeout(asked: Promise<void>, opening: Promise<unknown>) {
  const failure = opening.catch((error: { code: string }) => error.code)
  await asked
  jest.advanceTimersByTime(CONNECT_MS)
  expect(await failure).toBe("ETIMEDOUT")
}
