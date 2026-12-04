/**
 * What the composer says while asks wait: the agent is blocked on them, so a message typed now would only sit
 * behind them. The composer locks until they're answered. Null when nothing waits.
 */
export function lockedPlaceholder(pending: readonly { kind: "permission" | "question" }[]): string | null {
  if (!pending.length) return null
  return pending.some((p) => p.kind === "question") ? "Answer the question above" : "Allow or deny the request above"
}
