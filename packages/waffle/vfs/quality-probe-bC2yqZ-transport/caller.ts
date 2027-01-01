import type { DepClient } from "mode-dep";
export function reach(client: DepClient): number {
  return client.sendA() + client.sendB();
}
