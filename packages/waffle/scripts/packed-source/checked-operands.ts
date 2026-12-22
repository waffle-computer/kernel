import type { CheckedOperands } from "./classes.ts"

const COPIED =
  "the receiver gets plain data without methods, so nothing there reads a private member"
const LAUNCH_DATA =
  "launch data is posted to Workers, so it is plain records of handles, buffers and identities"
const PARSED = "the object is plain data from a message or a caller's request, never an instance"
const NATIVE = "the object is the browser's, and the names are the browser's API"

/**
 * Operations that see the property names of an object whose type is `any`, `unknown`, `object` or
 * as wide, each with the reason a renamed private member cannot matter there. Packing fails when
 * one is missing here, and when one here is no longer needed.
 */
export const CHECKED_OPERANDS: CheckedOperands = {
  "adapter/node-worker-scope.ts": { operations: ["postMessage"], reason: COPIED },
  "adapter/node-worker.ts": {
    operations: ["postMessage", "postMessage as a value"],
    reason: `${COPIED}; the value is only added to a set`,
  },
  "browser/audio/guest.ts": { operations: ["postMessage"], reason: COPIED },
  "browser/gpu/guest.ts": { operations: ["postMessage"], reason: COPIED },
  "browser/gpu/lowering.ts": {
    operations: ["Object.assign", "Object.hasOwn", "Reflect.get", "computed access"],
    reason: `descriptors are built here from decoded wire records; otherwise ${NATIVE}`,
  },
  "browser/gpu/metadata.ts": { operations: ["Reflect.get"], reason: NATIVE },
  "browser/grant-handoff.ts": {
    operations: ["object spread"],
    reason: "the two callers pass audio and media sessions, which are object literals",
  },
  "browser/media/codecs.ts": {
    operations: ["object spread"],
    reason: "codec configurations are parsed from a message or returned by the browser",
  },
  "browser/media/guest.ts": { operations: ["postMessage"], reason: COPIED },
  "browser/media/service-codec-ops.ts": {
    operations: ["object spread"],
    reason: "codec configurations are parsed from a message; reply fields are written in place",
  },
  "browser/media/wire.ts": { operations: ["JSON.stringify"], reason: COPIED },
  "browser/net/buffer-module.ts": {
    operations: ["computed access"],
    reason: "the object is a WebAssembly module's exports",
  },
  "browser/net/helper.ts": { operations: ["JSON.stringify"], reason: COPIED },
  "browser/net/outbound-socket.ts": { operations: ["JSON.stringify"], reason: COPIED },
  "browser/process-broker/bootstrap-claims.ts": {
    operations: ["object spread"],
    reason: LAUNCH_DATA,
  },
  "browser/process-broker/exec/staging.ts": { operations: ["object spread"], reason: LAUNCH_DATA },
  "browser/process-broker/process-owner.ts": {
    operations: ["postMessage", "postMessage as a value"],
    reason: `${COPIED}; the value is only looked up in a set`,
  },
  "browser/process-broker/root-directories.ts": {
    operations: ["object spread"],
    reason: LAUNCH_DATA,
  },
  "browser/process-broker/spawn-receipts.ts": {
    operations: ["object spread"],
    reason: LAUNCH_DATA,
  },
  "browser/process-broker/threads/attachments.ts": {
    operations: ["computed access"],
    reason: "the object is a literal filled in here, by provider name",
  },
  "browser/process-broker/worker-image.ts": { operations: ["postMessage"], reason: COPIED },
  "browser/process-owner-worker.ts": { operations: ["postMessage"], reason: COPIED },
  "browser/worker/fork-controller.ts": {
    operations: ["Object.keys"],
    reason: "only the number of names is used",
  },
  "browser/worker/host-hooks.ts": { operations: ["postMessage"], reason: COPIED },
  "browser/worker/process-bindings.ts": { operations: ["object spread"], reason: LAUNCH_DATA },
  "core/descriptor-binding.ts": {
    operations: ["Object.getOwnPropertyDescriptor"],
    reason: "callers name public fields of descriptor table entries, which are object literals",
  },
  "core/wasi/prepared-receipt.ts": { operations: ["Object.keys"], reason: PARSED },
  "core/worker-post.ts": {
    operations: ["postMessage as a value"],
    reason: "the value is only added to a set",
  },
  "proc/client/completion.ts": { operations: ["postMessage"], reason: COPIED },
  "proc/client/fork.ts": { operations: ["postMessage"], reason: COPIED },
  "proc/intrinsics/host.ts": {
    operations: ["Object.getOwnPropertyDescriptor", "postMessage", "structuredClone"],
    reason: `descriptors are read from built-in prototypes; for the rest, ${COPIED}`,
  },
  "proc/owner/attachment.ts": {
    operations: ["Object.getOwnPropertyDescriptor", "Object.keys", "postMessage"],
    reason: `tokens are marked plain object literals; for posts, ${COPIED}`,
  },
  "proc/owner/backing.ts": {
    operations: ["Object.values"],
    reason: "the walk reads every value and never a name",
  },
  "proc/owner/request-codec.ts": {
    operations: ["Object.defineProperty", "Object.hasOwn", "Object.keys", "Reflect.get"],
    reason: "a value with a prototype of its own is refused, and requests are plain records",
  },
  "proc/owner/service.ts": { operations: ["postMessage"], reason: COPIED },
  "proc/owner/spawn-action-parse.ts": {
    operations: ["Object.hasOwn", "computed access", "object spread"],
    reason: PARSED,
  },
  "proc/owner/spawn-validate.ts": { operations: ["Object.entries"], reason: PARSED },
  "proc/start-diagnostic.ts": {
    operations: ["Reflect.get"],
    reason: "callers name the public fields of a thrown error",
  },
  "proc/types.ts": { operations: ["object spread"], reason: PARSED },
  "proc/worker-client.ts": { operations: ["postMessage"], reason: COPIED },
  "runtime/capabilities.ts": {
    operations: ["Object.defineProperty", "Reflect.get", "Reflect.set"],
    reason: "the names are the keys of a typed table, and `keyof` leaves out private members",
  },
  "vfs/archive/format.ts": { operations: ["JSON.stringify"], reason: COPIED },
  "vfs/diskfs/workspace-catalog.ts": {
    operations: ["Object.entries", "Object.hasOwn"],
    reason: PARSED,
  },
  "vfs/ownership/presence.ts": { operations: ["postMessage"], reason: COPIED },
  "vfs/ownership/runtime-view.ts": { operations: ["postMessage"], reason: COPIED },
  "vfs/public/workspace-metadata.ts": {
    operations: ["Object.getOwnPropertyDescriptor", "Reflect.ownKeys"],
    reason: "a value with a prototype of its own is refused",
  },
  "vfs/transport/kernel-ops-wasi-ext.ts": { operations: ["JSON.stringify"], reason: COPIED },
  "vfs/worker/host-client.ts": {
    operations: ["postMessage", "postMessage as a value"],
    reason: `${COPIED}; the value is only looked up in a set`,
  },
  "vfs/worker/kernel-worker.ts": { operations: ["postMessage"], reason: COPIED },
  "vfs/worker/remote-client.ts": {
    operations: ["Object.keys", "computed access", "in", "new Proxy", "object spread"],
    reason: "options are plain records, and the proxied object is a literal filled in here",
  },
  "vfs/worker/remote-objects.ts": {
    operations: ["computed access"],
    reason: "the names are public methods and fields listed in the protocol",
  },
}
