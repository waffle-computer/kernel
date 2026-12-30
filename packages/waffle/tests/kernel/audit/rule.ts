import { MAX_WORKERS } from "../../../kernel/tables/layout.ts"

/** Stable labels at the start of the simulator's diagnostics. */
export const Rule = {
  F1: "F1",
  F2: "F2",
  F3: "F3",
  I1: "I1",
  I2: "I2",
  I3: "I3",
  L1: "L1",
  L2: "L2",
  L4: "L4",
  P1: "P1",
  P2: "P2",
  P3: "P3",
  P4: "P4",
  P5: "P5",
  P6: "P6",
  P7: "P7",
  P8: "P8",
  P9: "P9",
  S1: "S1",
  S2: "S2",
  S3: "S3",
  S4: "S4",
  S5: "S5",
  S6: "S6",
  S7: "S7",
  S8: "S8",
  S10: "S10",
  T1: "T1",
  T2: "T2",
  W1: "W1",
  W2: "W2",
  W3: "W3",
  W4: "W4",
  X1: "X1",
  X2: "X2",
  X3: "X3",
  X4: "X4",
  X5: "X5",
  X6: "X6",
} as const
export type Say = (rule: (typeof Rule)[keyof typeof Rule], text: string) => void
export const within = (value: number, end: number): boolean => value >= 0 && value < end

export const LAST_OWNER = MAX_WORKERS + 2
