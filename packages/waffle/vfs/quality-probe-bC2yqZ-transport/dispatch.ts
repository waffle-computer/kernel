import { ProbeOp } from "./operations.ts";
export function handle(op: number): number {
  switch (op) {
    case ProbeOp.A:
      return 1;
  }
  switch (op) {
    case ProbeOp.B:
      return 1;
  }
  return 0;
}
