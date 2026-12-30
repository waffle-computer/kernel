/** On the TypeScript core, wait still counts a zombie when it only asks about stops.
 * With WNOHANG that gives an empty answer. Without it the parent could sleep for good.
 * Linux wait_consider_task and the Rust core skip this child. */
export const FamilyKnown = {
  ZOMBIE: "known.wait-for-a-stop-counts-an-ended-child",
} as const
