import { Button } from '@linagora/twake-mui'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useT } from '../i18n/useT.js'

/**
 * Whether the form under a list is open (`prefix`: the ids of its fields, `values`: what they hold). Opened, the focus
 * goes to the field named; closed, back to the button that opened it, or to "Add" when that one is gone. Both wait
 * until they can take it.
 */
export const useItemForm = (prefix: string, values: object) => {
  const [open, setOpen] = useState(false)
  const opener = useRef<Element | null>(null)
  const target = useRef<(() => Element | null) | null>(null)
  // What the form held when it opened, null until the render that shows it.
  const initial = useRef<string | null>(null)
  useEffect(() => {
    if (open) initial.current ??= JSON.stringify(values)
    const el = target.current?.() as HTMLButtonElement | null | undefined
    if (!el || el.disabled) return
    target.current = null
    el.focus()
  })
  return {
    prefix,
    open,
    show: (field: string) => {
      opener.current = document.activeElement
      target.current = () => document.getElementById(`${prefix}-${field}`)
      initial.current = null
      setOpen(true)
    },
    /** `back`: false when the focus goes to what is said of a deletion. */
    close: (back = true) => {
      const from = opener.current
      target.current = back ? () => (from?.isConnected && from !== document.body ? from : document.getElementById(`${prefix}-add`)) : null
      setOpen(false)
    },
    /**
     * Escape gives up a form left as it opened: one key never loses what was typed. Nor while it is being sent (`busy`),
     * its answer may name a field.
     */
    onEscape: (busy: boolean, giveUp: () => void) => (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy && JSON.stringify(values) === initial.current) giveUp()
    }
  }
}

/** Under the list, while its form is closed. `first`: the first field of a new item. */
export const AddButton = ({ form, first, onAdd, disabled }: { form: ReturnType<typeof useItemForm>; first: string; onAdd: () => void; disabled: boolean }) => {
  const { t } = useT()
  return form.open ? null : (
    <Button
      id={`${form.prefix}-add`}
      className="u-mt-1"
      onClick={() => {
        onAdd()
        form.show(first)
      }}
      disabled={disabled}
    >
      {t('admin.add')}
    </Button>
  )
}
