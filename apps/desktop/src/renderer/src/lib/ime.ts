/** True when Enter belongs to IME candidate confirmation, not app-level submit. */
export function isImeConfirmationKey(input: {
  isComposing: boolean
  keyCode: number
  compositionActive: boolean
  compositionEndedAt: number | null
  now: number
}): boolean {
  return (
    input.isComposing ||
    input.keyCode === 229 ||
    input.compositionActive ||
    (input.compositionEndedAt !== null && input.now - input.compositionEndedAt < 120)
  )
}
