/**
 * ⌘ over the chat: the block under the pointer (a code block, an inline `code`, a paragraph, a list item, a
 * table cell, a message bubble) is outlined, ⌘-click copies it and ⇧⌘-click quotes it in the composer to ask
 * about it (ChatView.tsx). What's copied is the text as shown; what's quoted is the markdown it came from,
 * when the block knows its source lines (`data-src`, set by the chat's markdown renderer).
 */

export type Pick = {
  el: HTMLElement
  /** The text as shown, for the clipboard */
  copy: string
  /** Markdown, for the quote */
  quote: string
}

/** A rendered markdown box → its source, so blocks can quote the markdown they came from */
export const markdownSource = new WeakMap<Element, string>()

const BLOCKS = "p, h1, h2, h3, h4, h5, h6, li, th, td, .chat-bubble"

/** The lines `data-src="start:end"` points at in the markdown box around `el`, if it has them */
function sourceOf(el: HTMLElement): string | undefined {
  const range = el.dataset.src?.split(":").map(Number)
  const text = markdownSource.get(el.closest(".chat-md")!)
  if (!range || range.some(isNaN) || text === undefined) return
  return text.split("\n").slice(range[0], range[1]).join("\n").trim() || undefined
}

/** What ⌘-click would take at `target`, or null when there's nothing there to take */
export function pickAt(at: EventTarget | null): Pick | null {
  const target = at as Element | null
  if (!target?.closest?.(".chat-msg")) return null
  const code = target.closest<HTMLElement>(".chat-code, .chat-cmd")
  if (code) {
    const text = (code.querySelector("pre code") ?? code).textContent!.replace(/\n$/, "")
    return text.trim() ? { el: code, copy: text, quote: sourceOf(code) ?? fenced(text) } : null
  }
  const inline = target.closest<HTMLElement>("code")
  if (inline?.textContent) return { el: inline, copy: inline.textContent, quote: fencedInline(inline.textContent) }
  const block = target.closest<HTMLElement>(BLOCKS)
  const text = block?.innerText ?? block?.textContent
  if (!block || !text?.trim()) return null
  return { el: block, copy: text.trim(), quote: sourceOf(block) ?? text.trim() }
}

function fenced(code: string) {
  const longest = Math.max(2, ...(code.match(/`+/g) ?? []).map((t) => t.length))
  const ticks = "`".repeat(longest + 1)
  return `${ticks}\n${code}\n${ticks}`
}

function fencedInline(code: string) {
  const ticks = code.includes("`") ? "``" : "`"
  return ticks === "``" ? `\`\` ${code} \`\`` : `\`${code}\``
}

/** `text` as a markdown quote, with a blank line after it for the question */
export function quoteBlock(text: string): string {
  return `${text
    .trim()
    .split("\n")
    .map((l) => (l.trim() ? `> ${l}` : ">"))
    .join("\n")}\n\n`
}

/** What goes in a composer holding `current` to add `quote` at its end: the quote, apart from what's there */
export function quoteInsert(current: string, quote: string): string {
  if (!current.trim()) return quote
  return `${current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n"}${quote}`
}
