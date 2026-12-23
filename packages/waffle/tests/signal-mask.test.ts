import { expect, test } from "bun:test"
import {
  SignalMaskHow,
  changeSignalMask,
  createSignalState,
  publishSignal,
  signalMask,
} from "../proc/signals.js"

const { BLOCK, UNBLOCK, SETMASK } = SignalMaskHow
const set = (...signals: number[]) =>
  signals.reduce((bits, signal) => bits | (1n << BigInt(signal - 1)), 0n)

test("SIGKILL and SIGSTOP cannot be blocked and the mask operations follow sigprocmask", () => {
  const state = createSignalState()
  const all = (1n << 64n) - 1n
  expect(changeSignalMask(state, SETMASK, all).previous).toBe(0n)
  // Masking them is a silent no-op; bits 32 and 33 name no signal.
  const expected = all & ~set(9, 19) & ~(3n << 31n)
  expect(signalMask(state)).toBe(expected)
  expect(publishSignal(state, 9)).toBe("default")
  expect(changeSignalMask(state, UNBLOCK, set(2, 64)).previous).toBe(expected)
  expect(signalMask(state)).toBe(expected & ~set(2, 64))
  expect(changeSignalMask(state, BLOCK, set(64)).previous).toBe(expected & ~set(2, 64))
  expect(signalMask(state)).toBe(expected & ~set(2))
  expect(changeSignalMask(state, SETMASK, set(3)).previous).toBe(expected & ~set(2))
  expect(signalMask(state)).toBe(set(3))
  expect(() => changeSignalMask(state, 3, 0n)).toThrow("invalid signal mask operation")
  expect(signalMask(state)).toBe(set(3))
})
