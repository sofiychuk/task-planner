import { computed } from 'vue'

// A textarea displays CR and CRLF as LF. Vue can emit input even when an
// IME composition is canceled. Only write back an actual change to the view.
export function plannerTextView(read, write) {
  const view = () => String(read() ?? '').replace(/\r\n?/g, '\n')
  return computed({
    get: view,
    set(value) {
      if (value !== view()) write(value)
    },
  })
}

// Keep the single-line form shortcut without letting the browser strip LF.
// The textarea's native Shift+Enter and IME behavior are left alone.
export function submitPlannerTextOnEnter(event) {
  if (event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (!event.repeat) event.currentTarget.form?.querySelector('button[type="submit"]')?.click()
}
