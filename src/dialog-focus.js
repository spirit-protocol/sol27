// The keyboard follows the front dialog: into it when it opens, round inside it, and back to where it was when it closes.
const DIALOG = '[role="dialog"][aria-modal="true"]'
const STOPS = 'a[href],button,input,select,textarea,summary,iframe,[controls],[tabindex]'
const shown = (el) => Boolean(el?.checkVisibility({ visibilityProperty: true }) && !el.matches(':disabled') && !el.closest('[inert]'))

// `home` names the control to go to when the one that opened the dialog is gone.
export function keepFocusInDialogs(home) {
  const open = [] // { dialog, back }, the front one last
  let last = null // the control used last, not counting a dialog that is only now opening
  const front = () => open.at(-1)?.dialog
  const known = (el) => { const d = el.closest(DIALOG); return !d || open.some((o) => o.dialog === d) }
  const enter = (dialog) => {
    if (dialog.contains(document.activeElement)) return
    dialog.tabIndex = -1
    dialog.focus({ preventScroll: true })
  }
  const note = (el) => {
    const stop = el.closest(STOPS)
    if (stop && known(stop)) last = stop.closest('[role="menu"]') ? document.querySelector('[aria-haspopup="menu"]') : stop
  }

  const sync = () => {
    const now = [...document.querySelectorAll(`${DIALOG}.open`)].filter(shown)
    const was = front()
    let back = null
    for (let i = open.length - 1; i >= 0; i--) if (!now.includes(open[i].dialog)) back = open.splice(i, 1)[0].back
    for (const dialog of now) if (!open.some((o) => o.dialog === dialog)) open.push({ dialog, back: shown(last) ? last : back })
    const dialog = front()
    if (dialog === was) return
    if (dialog && !(shown(back) && dialog.contains(back))) enter(dialog)
    else if (document.activeElement === document.body || !shown(document.activeElement)) (shown(back) ? back : home())?.focus({ preventScroll: true })
  }
  new MutationObserver(sync).observe(document.body, { subtree: true, attributeFilter: ['class', 'hidden'] })
  sync()

  document.addEventListener('click', (e) => note(e.target), true)
  document.addEventListener('focusin', (e) => {
    const dialog = front()
    if (dialog && shown(dialog) && !dialog.contains(e.target) && known(e.target)) enter(dialog)
    else note(e.target)
  })
  document.addEventListener('keydown', (e) => {
    const dialog = front()
    if (e.key !== 'Tab' || !dialog) return
    const stops = [...dialog.querySelectorAll(STOPS)].filter((el) => el.tabIndex >= 0 && shown(el))
    const at = stops.indexOf(document.activeElement)
    if (at > 0 && at < stops.length - 1) return
    if (at === (e.shiftKey ? stops.length - 1 : 0) && stops.length > 1) return
    e.preventDefault()
    ;(stops.at(e.shiftKey ? -1 : 0) ?? dialog).focus()
  })
}
