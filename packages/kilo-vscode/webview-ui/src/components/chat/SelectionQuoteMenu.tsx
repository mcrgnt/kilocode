/**
 * Floating context menu for text selected inside an assistant message.
 * Opened by right-clicking a non-empty selection; the native menu stays
 * untouched when there is no selection.
 *
 * - "Comment on selection" dispatches a `kilo:prompt-quote` CustomEvent that
 *   PromptInput listens for and appends to the chat box as a markdown
 *   blockquote, so the user can type their comment right below the quote.
 * - "Copy" copies the selection, keeping the native behavior available.
 */

import { onCleanup, onMount } from "solid-js"
import { Portal } from "solid-js/web"
import { useLanguage } from "../../context/language"

export interface QuoteSelection {
  x: number
  y: number
  text: string
}

const MENU_WIDTH = 230
const MENU_HEIGHT = 88

export const SelectionQuoteMenu = (props: {
  selection: QuoteSelection
  onClose: () => void
}) => {
  const { t } = useLanguage()
  let rootRef: HTMLDivElement | undefined

  const onPointerDown = (event: MouseEvent) => {
    if (rootRef && !rootRef.contains(event.target as Node)) props.onClose()
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") props.onClose()
  }
  const onScroll = () => props.onClose()

  onMount(() => {
    window.addEventListener("mousedown", onPointerDown, true)
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("scroll", onScroll, true)
  })
  onCleanup(() => {
    window.removeEventListener("mousedown", onPointerDown, true)
    window.removeEventListener("keydown", onKeyDown)
    window.removeEventListener("scroll", onScroll, true)
  })

  const quote = () => {
    window.dispatchEvent(new CustomEvent("kilo:prompt-quote", { detail: { text: props.selection.text } }))
    props.onClose()
  }

  const copy = () => {
    navigator.clipboard?.writeText(props.selection.text).catch(() => {})
    props.onClose()
  }

  const left = () => Math.max(8, Math.min(props.selection.x, window.innerWidth - MENU_WIDTH - 8))
  const top = () => Math.max(8, Math.min(props.selection.y, window.innerHeight - MENU_HEIGHT - 8))

  return (
    <Portal>
      <div
        ref={rootRef}
        class="selection-quote-menu"
        style={{ left: `${left()}px`, top: `${top()}px` }}
        role="menu"
        onContextMenu={(event) => event.preventDefault()}
      >
        <button type="button" class="selection-quote-menu-item" role="menuitem" onClick={quote}>
          {t("chat.quote.comment")}
        </button>
        <button type="button" class="selection-quote-menu-item" role="menuitem" onClick={copy}>
          {t("chat.quote.copy")}
        </button>
      </div>
    </Portal>
  )
}