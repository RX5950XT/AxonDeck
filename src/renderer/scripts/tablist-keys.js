/**
 * 分頁列的鍵盤操作：左右鍵、Home、End 換到別顆並直接切過去；Tab 只停在目前那顆。
 * 只要各頁自己把 aria-selected 改對，這裡就跟著調 tabindex，不必另外通知。
 * @param {HTMLElement | null} tablist
 */
export function bindTablistKeys(tablist) {
  if (!tablist) return
  const all = () => [...tablist.querySelectorAll('[role="tab"]')]
  const syncTabindex = () => {
    const tabs = all()
    const current = tabs.find((tab) => tab.getAttribute('aria-selected') === 'true') || tabs[0]
    for (const tab of tabs) tab.tabIndex = tab === current ? 0 : -1
  }
  tablist.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    const tabs = all().filter((tab) => !tab.hidden && !tab.disabled)
    const at = tabs.indexOf(event.target.closest('[role="tab"]'))
    if (at < 0) return
    const next = {
      ArrowLeft: (at - 1 + tabs.length) % tabs.length,
      ArrowRight: (at + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1
    }[event.key]
    if (next === undefined) return
    event.preventDefault()
    tabs[next].focus()
    tabs[next].click()
  })
  new MutationObserver(syncTabindex).observe(tablist, { subtree: true, childList: true, attributeFilter: ['aria-selected'] })
  syncTabindex()
}
