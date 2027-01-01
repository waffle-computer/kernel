import { ProbeOp } from "./operations.ts";
export class ProbeClient {
  private send(op: number, flags = 0): number {
    return op + flags;
  }
  invoke(op: number, flags = 0): number {
    return this.send(op, flags);
  }
  sendA(): number {
    return this.send(ProbeOp.A);
  }
  sendB(): number {
    return this.send(ProbeOp.B);
  }
}
