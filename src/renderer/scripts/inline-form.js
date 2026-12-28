/**
 * 就地填的小表單：直接長在按鈕旁邊，不跳視窗。同時只開一張。
 * 只有一格名字要打時用 `inline-edit.js`；要填兩格以上、或允許留空才用這個。
 */

import { initCustomSelects } from './custom-select.js'

/** @typedef {{ key: string, label: string, type?: 'select' | 'checkbox', value?: string | boolean, placeholder?: string, hint?: string, showLabel?: boolean, required?: boolean, maxLength?: number, options?: Array<{ value: string, label: string }> }} Field */

/** @type {{ form: HTMLFormElement, label: string, close: () => void } | null} */
let active = null

/** 收掉開著的表單（換專案時用） */
export function cancelInlineForm() {
  active?.close()
}

/**
 * @param {(form: HTMLFormElement) => void} mount 把表單放進畫面
 * @param {{ label: string, fields: Field[], confirmText: string, onSubmit: (values: any) => Promise<boolean>, onClose?: () => void }} options
 *   onSubmit 回 false＝沒做成，表單留著讓人改
 */
export function openInlineForm(mount, { label, fields, confirmText, onSubmit, onClose }) {
  // 再按一次同一顆「新增」是回到那張表，不清掉打到一半的字
  if (active?.form.isConnected && active.label === label) {
    focusFirst(active.form)
    return
  }
  cancelInlineForm()
  const form = document.createElement('form')
  form.className = 'inline-form'
  form.setAttribute('aria-label', label)
  const controls = fields.map((field) => ({ field, input: buildField(form, field) }))
  const submit = button('submit', 'btn btn-primary btn-sm', confirmText)
  const cancel = button('button', 'btn btn-secondary btn-sm', '取消')
  const actions = document.createElement('div')
  actions.className = 'inline-form-actions'
  actions.append(cancel, submit)
  form.append(actions)

  const close = () => {
    if (active?.form !== form) return
    active = null
    form.remove()
    onClose?.()
  }
  cancel.addEventListener('click', close)
  // 表單可能長在編輯器裡面，打字不能漏出去變成快捷鍵
  for (const type of ['keydown', 'keypress', 'keyup', 'paste']) {
    form.addEventListener(type, (event) => event.stopPropagation())
  }
  form.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return
    // 展開中的下拉已經用掉這顆 Esc（收選單）
    if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); close() }
  })
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (submit.disabled) return
    submit.disabled = true
    const done = await onSubmit(Object.fromEntries(controls.map(({ field, input }) => (
      [field.key, input.type === 'checkbox' ? input.checked : input.value.trim()]
    )))).catch((error) => { console.error('[inline-form]', error); return false })
    submit.disabled = false
    if (done) close()
    else if (active?.form === form) focusFirst(form)
  })

  active = { form, label, close }
  mount(form)
  initCustomSelects(form)
  form.scrollIntoView({ block: 'nearest' })
  focusFirst(form)
}

function focusFirst(form) {
  const input = form.querySelector('input:not([type="checkbox"])')
  input?.focus({ preventScroll: true })
  input?.select()
}

function button(type, className, text) {
  const node = document.createElement('button')
  node.type = type
  node.className = className
  node.textContent = text
  return node
}

/** @param {HTMLFormElement} form @param {Field} field */
function buildField(form, field) {
  const input = document.createElement(field.type === 'select' ? 'select' : 'input')
  input.setAttribute('aria-label', field.label)
  if (field.hint) input.title = field.hint
  const row = document.createElement('label')
  row.className = 'inline-form-field'
  const text = document.createElement('span')
  text.textContent = field.label
  if (field.type === 'checkbox') {
    input.type = 'checkbox'
    input.checked = field.value === true
    row.classList.add('is-check')
    row.append(input, text)
  } else {
    input.className = field.type === 'select' ? 'select' : 'input'
    for (const item of field.options || []) input.append(new Option(item.label, item.value))
    input.value = field.value || ''
    if (field.type !== 'select') {
      input.type = 'text'
      input.spellcheck = false
      input.placeholder = field.placeholder || ''
      input.required = field.required === true
      if (field.maxLength) input.maxLength = field.maxLength
    }
    if (field.showLabel) row.append(text)
    row.append(input)
  }
  form.append(row)
  return input
}
