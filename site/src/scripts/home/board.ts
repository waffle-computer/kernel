// Each section owns its effects. Cancelling a running animation also stops
// delayed keyframes, so a pause never lets another block rise afterwards.
export function pulse(root: HTMLElement, selector: string): void {
  const targets = root.querySelectorAll(selector)
  for (const [index, target] of targets.entries()) {
    target.animate(
      [
        { transform: "translateY(10px)", opacity: 0.45 },
        { transform: "translateY(0)", opacity: 1 },
      ],
      {
        duration: 270,
        delay: (index % 2) * 90,
        easing: "cubic-bezier(0.23, 1, 0.32, 1)",
        fill: "backwards",
      },
    )
  }
}

export function stopEffects(root: HTMLElement): void {
  for (const effect of root.getAnimations({ subtree: true })) effect.cancel()
}
