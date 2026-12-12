export async function copyText(text: string): Promise<void> {
  // Electron 禁用网页剪贴板权限，先在点击事件内执行普通选区复制。
  const active = document.activeElement
  const selection = window.getSelection()
  const ranges = selection
    ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange())
    : []
  const field = document.createElement('textarea')
  field.readOnly = true
  field.tabIndex = -1
  field.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none'
  document.body.appendChild(field)
  try {
    field.value = text
    field.focus({ preventScroll: true })
    field.select()
    if (document.execCommand('copy')) return
  } catch {
    // 部分浏览器仅支持异步剪贴板接口。
  } finally {
    field.remove()
    if (active instanceof HTMLElement) active.focus({ preventScroll: true })
    if (selection && ranges.length) {
      selection.removeAllRanges()
      for (const range of ranges) selection.addRange(range)
    }
  }
  await navigator.clipboard.writeText(text)
}
