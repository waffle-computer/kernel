/** What a program asks `poll_oneoff` and what it hears, as numbers in its memory, see docs/host-abi.md. */

/** The kinds of a question, and the bytes of a question and of an answer. */
export enum Sub {
  CLOCK = 0,
  FD_READ = 1,
  FD_WRITE = 2,
  FD_STATE = 3,
  FD_RDHUP = 4,
  BYTES = 48,
  EVENT_BYTES = 32,
}
export const REVENTS_MARK = 0x8000
export const REVENTS_SHIFT = 8
export const RDHUP_MARK = 0x4000
export const HANGUP = 1
export enum PollBit {
  IN = 0x1,
  OUT = 0x4,
  ERR = 0x8,
  HUP = 0x10,
  NVAL = 0x20,
  RDHUP = 0x2000,
}
