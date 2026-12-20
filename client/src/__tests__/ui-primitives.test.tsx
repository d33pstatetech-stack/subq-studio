import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  Banner, Button, Checkbox, ConfirmProvider, CopyButton, EmptyState, Field, IconButton, Input, Modal, Progress,
  Segmented, Select, Stars, TabPanel, Textarea, ToastProvider, useConfirm, useToast,
} from '../ui/primitives'
import Icon, { hasIcon } from '../ui/Icon'

/**
 * Component tests for the design-system primitives, driven through the real
 * DOM (jsdom + react-dom) because the project has no testing-library.
 * They pin the behaviours the accessibility tickets asked for: modal focus
 * trap / restore / Escape, segmented keyboard model and roles, the star
 * radiogroup, label↔control pairing and the in-app confirm dialog.
 */

let root: Root | null = null
let container: HTMLDivElement

beforeEach(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
})

afterEach(() => {
  act(() => root?.unmount())
  root = null
  container.remove()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function render(ui: ReactNode) {
  act(() => {
    root = createRoot(container)
    root.render(ui)
  })
}

function click(el: Element | null) {
  expect(el, 'element to click').toBeTruthy()
  act(() => { (el as HTMLElement).click() })
}

function key(target: Element | Document, init: KeyboardEventInit) {
  act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })) })
}

const byText = (selector: string, text: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((n) => (n.textContent || '').trim() === text)

/* ───────────────────────── Modal ───────────────────────── */

function ModalHarness() {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" id="opener" onClick={() => setOpen(true)}>Open</button>
      <button type="button" id="outside">Outside</button>
      <Modal open={open} onClose={() => setOpen(false)} title="Test dialog">
        <button type="button" id="first">First</button>
        <button type="button" id="last">Last</button>
      </Modal>
    </div>
  )
}

describe('Modal', () => {
  it('moves focus into the dialog, labels it and hides the rest of the page', () => {
    render(<ModalHarness />)
    click(document.getElementById('opener'))

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
    expect(dialog).toBeTruthy()
    expect(dialog!.getAttribute('aria-modal')).toBe('true')
    const heading = document.getElementById(dialog!.getAttribute('aria-labelledby')!)
    expect(heading?.tagName).toBe('H2')
    expect(heading?.textContent).toBe('Test dialog')

    // focus lands on the first focusable control inside the dialog
    expect(dialog!.contains(document.activeElement)).toBe(true)
    expect((document.activeElement as HTMLElement).getAttribute('aria-label')).toBe('Close')

    // the page behind it is inert, hidden from AT and cannot scroll
    expect(container.hasAttribute('inert')).toBe(true)
    expect(container.getAttribute('aria-hidden')).toBe('true')
    expect(document.body.style.overflow).toBe('hidden')
  })

  it('traps Tab and Shift+Tab inside the dialog', () => {
    render(<ModalHarness />)
    click(document.getElementById('opener'))
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    const focusables = [...dialog.querySelectorAll<HTMLElement>('button')]
    const first = focusables[0]
    const last = focusables[focusables.length - 1]

    last.focus()
    key(document.activeElement!, { key: 'Tab' })
    expect(document.activeElement).toBe(first)

    key(document.activeElement!, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)

    // focus that escaped (e.g. a click on the backdrop) is pulled back in
    ;(document.activeElement as HTMLElement).blur()
    key(document, { key: 'Tab' })
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('closes on Escape and hands focus back to the opener', () => {
    render(<ModalHarness />)
    const opener = document.getElementById('opener')!
    opener.focus()
    click(opener)
    expect(document.querySelector('[role="dialog"]')).toBeTruthy()

    key(document, { key: 'Escape' })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(opener)
    expect(container.hasAttribute('inert')).toBe(false)
    expect(container.hasAttribute('aria-hidden')).toBe(false)
    expect(document.body.style.overflow).toBe('')
  })

  it('does not steal focus when the parent re-renders with a new onClose', () => {
    function ReRendering() {
      const [open, setOpen] = useState(false)
      const [, force] = useState(0)
      return (
        <div>
          <button type="button" id="opener" onClick={() => setOpen(true)}>Open</button>
          <button type="button" id="rerender" onClick={() => force((n) => n + 1)}>Re-render</button>
          <Modal open={open} onClose={() => setOpen(false)} title="Stable">
            <button type="button" id="inside">Inside</button>
          </Modal>
        </div>
      )
    }
    render(<ReRendering />)
    click(document.getElementById('opener'))
    const inside = document.getElementById('inside')!
    inside.focus()
    click(document.getElementById('rerender'))
    expect(document.activeElement).toBe(inside)
  })

  it('closes from the backdrop and from the close button', () => {
    render(<ModalHarness />)
    click(document.getElementById('opener'))
    click(document.querySelector('[role="dialog"]')!.previousElementSibling)
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    click(document.getElementById('opener'))
    click(document.querySelector('[role="dialog"] button[aria-label="Close"]'))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })
})

/* ───────────────────────── Segmented ───────────────────────── */

describe('Segmented', () => {
  const options = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }]

  function GroupHarness() {
    const [v, setV] = useState('a')
    return <Segmented value={v} onChange={setV} options={options} label="Sort" />
  }

  it('is a group of toggle buttons with a roving tabindex', () => {
    render(<GroupHarness />)
    const group = document.querySelector('[role="group"]')!
    expect(group.getAttribute('aria-label')).toBe('Sort')
    const buttons = [...group.querySelectorAll('button')]
    expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false'])
    expect(buttons.map((b) => b.getAttribute('tabindex'))).toEqual(['0', '-1', '-1'])
    // filters are not tabs
    expect(group.querySelector('[role="tab"]')).toBeNull()
  })

  it('moves focus with the arrow keys, Home and End without changing the filter', () => {
    render(<GroupHarness />)
    const buttons = [...document.querySelectorAll('[role="group"] button')] as HTMLButtonElement[]
    buttons[0].focus()

    key(document.activeElement!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(buttons[1])
    key(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(buttons[2])
    key(document.activeElement!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(buttons[0])
    key(document.activeElement!, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(buttons[2])
    key(document.activeElement!, { key: 'Home' })
    expect(document.activeElement).toBe(buttons[0])
    key(document.activeElement!, { key: 'End' })
    expect(document.activeElement).toBe(buttons[2])
    // focus only: the selection is unchanged until the button is activated
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true')

    click(buttons[1])
    expect(buttons[1].getAttribute('aria-pressed')).toBe('true')
    expect(buttons[1].getAttribute('tabindex')).toBe('0')
    expect(buttons[0].getAttribute('tabindex')).toBe('-1')
  })

  it('is a real tablist when asked, with arrow-key selection and aria-controls', () => {
    function TabsHarness() {
      const [v, setV] = useState('a')
      return (
        <>
          <Segmented role="tablist" id="demo" value={v} onChange={setV} options={options} label="Views" />
          <TabPanel id="demo" value={v}>panel {v}</TabPanel>
        </>
      )
    }
    render(<TabsHarness />)
    const list = document.querySelector('[role="tablist"]')!
    const tabs = [...list.querySelectorAll('[role="tab"]')] as HTMLButtonElement[]
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false'])
    expect(tabs[0].getAttribute('aria-controls')).toBe('demo-panel-a')

    tabs[0].focus()
    key(document.activeElement!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tabs[1])
    expect(tabs[1].getAttribute('aria-selected')).toBe('true')

    const panel = document.querySelector('[role="tabpanel"]')!
    expect(panel.id).toBe('demo-panel-b')
    expect(panel.getAttribute('aria-labelledby')).toBe('demo-tab-b')
    expect(panel.textContent).toBe('panel b')
  })
})

/* ───────────────────────── Stars ───────────────────────── */

describe('Stars', () => {
  function StarsHarness({ readOnly }: { readOnly?: boolean }) {
    const [v, setV] = useState<number | null>(2)
    return (
      <div>
        <Stars value={v} onChange={readOnly ? undefined : setV} readOnly={readOnly} label="Rate this run" />
        <output id="value">{String(v)}</output>
      </div>
    )
  }

  it('is a radiogroup with one checked star and a roving tabindex', () => {
    render(<StarsHarness />)
    const group = document.querySelector('[role="radiogroup"]')!
    expect(group.getAttribute('aria-label')).toBe('Rate this run')
    const radios = [...group.querySelectorAll('[role="radio"]')] as HTMLButtonElement[]
    expect(radios).toHaveLength(5)
    expect(radios.map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false', 'false', 'false'])
    expect(radios.map((r) => r.getAttribute('tabindex'))).toEqual(['-1', '0', '-1', '-1', '-1'])
    expect(radios[1].getAttribute('aria-label')).toBe('2 stars')
    expect(radios[0].getAttribute('aria-label')).toBe('1 star')
  })

  it('selects with the arrow keys and clears with the clear control', () => {
    render(<StarsHarness />)
    const radios = [...document.querySelectorAll('[role="radio"]')] as HTMLButtonElement[]
    radios[1].focus()

    key(document.activeElement!, { key: 'ArrowRight' })
    expect(document.getElementById('value')!.textContent).toBe('3')
    expect(document.activeElement).toBe(radios[2])
    expect(radios[2].getAttribute('aria-checked')).toBe('true')

    key(document.activeElement!, { key: 'End' })
    expect(document.getElementById('value')!.textContent).toBe('5')
    key(document.activeElement!, { key: 'ArrowRight' })
    expect(document.getElementById('value')!.textContent).toBe('5')
    key(document.activeElement!, { key: 'Home' })
    expect(document.getElementById('value')!.textContent).toBe('1')

    // clicking the selected star clears it; the clear control stays available
    click(radios[0])
    expect(document.getElementById('value')!.textContent).toBe('null')
    const clear = document.querySelector<HTMLButtonElement>('[aria-label="Clear rating"]')!
    expect(clear).toBeTruthy()
    expect(clear.disabled).toBe(true)
    expect(radios[0].getAttribute('tabindex')).toBe('0')

    click(radios[3])
    expect(document.getElementById('value')!.textContent).toBe('4')
    expect(clear.disabled).toBe(false)
    click(clear)
    expect(document.getElementById('value')!.textContent).toBe('null')

    // keyboard users can clear too
    click(radios[4])
    radios[4].focus()
    key(document.activeElement!, { key: 'Delete' })
    expect(document.getElementById('value')!.textContent).toBe('null')
  })

  it('is inert when read-only', () => {
    render(<StarsHarness readOnly />)
    const radios = [...document.querySelectorAll('[role="radio"]')] as HTMLButtonElement[]
    expect(radios.every((r) => r.disabled)).toBe(true)
    expect(document.querySelector('[aria-label="Clear rating"]')).toBeNull()
    key(radios[1], { key: 'ArrowRight' })
    expect(document.getElementById('value')!.textContent).toBe('2')
  })
})

/* ───────────────────────── Field ───────────────────────── */

describe('Field', () => {
  it('pairs a real label with a simple control and wires hint, description and error', () => {
    render(
      <Field label="Base URL" hint="https only" description="Where the request goes" error="Must be https" required>
        <Input defaultValue="http://x" />
      </Field>,
    )
    const label = container.querySelector('label')!
    const input = container.querySelector('input')!
    expect(label.getAttribute('for')).toBe(input.id)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.getAttribute('aria-required')).toBe('true')
    const described = (input.getAttribute('aria-describedby') || '').split(' ')
    expect(described).toHaveLength(3)
    for (const id of described) expect(document.getElementById(id)).toBeTruthy()
    const error = container.querySelector('[role="alert"]')!
    expect(error.textContent).toBe('Must be https')
    expect(described).toContain(error.id)
    expect(label.textContent).toContain('(required)')
  })

  it('keeps a control id that the caller already set', () => {
    render(<Field label="Model"><Input id="custom-id" /></Field>)
    expect(container.querySelector('label')!.getAttribute('for')).toBe('custom-id')
    expect(container.querySelector('input')!.id).toBe('custom-id')
  })

  it('never wraps a composite control in a label', () => {
    render(
      <Field label="HuggingFace URL">
        <div className="flex"><Input /><Button>Resolve</Button></div>
      </Field>,
    )
    expect(container.querySelector('label')).toBeNull()
    const group = container.querySelector('[role="group"]')!
    const labelSpan = document.getElementById(group.getAttribute('aria-labelledby')!)
    expect(labelSpan?.textContent).toBe('HuggingFace URL')
    // the inner inputs keep their own identity: no stray id was injected
    expect(group.querySelector('input')!.id).toBe('')
  })

  it('renders a fieldset and legend for groups', () => {
    render(
      <Field group label="Parameters" description="Pick one">
        <div><input type="radio" name="p" aria-label="one" /><input type="radio" name="p" aria-label="two" /></div>
      </Field>,
    )
    const fieldset = container.querySelector('fieldset')!
    expect(fieldset.querySelector('legend')!.textContent).toBe('Parameters')
    expect(container.querySelector('label')).toBeNull()
    expect(fieldset.getAttribute('aria-describedby')).toBeTruthy()
  })

  it('labels a textarea and a select the same way', () => {
    render(
      <>
        <Field label="Notes"><Textarea /></Field>
        <Field label="Status"><Select><option>a</option></Select></Field>
      </>,
    )
    const labels = [...container.querySelectorAll('label')]
    expect(labels).toHaveLength(2)
    expect(labels[0].getAttribute('for')).toBe(container.querySelector('textarea')!.id)
    expect(labels[1].getAttribute('for')).toBe(container.querySelector('select')!.id)
  })
})

/* ───────────────────────── useConfirm ───────────────────────── */

describe('useConfirm', () => {
  function ConfirmHarness() {
    const confirm = useConfirm()
    const [result, setResult] = useState('none')
    return (
      <div>
        <button type="button" id="ask" onClick={async () => setResult(String(await confirm({ title: 'Delete run?', description: 'This cannot be undone.', destructive: true, confirmLabel: 'Delete' })))}>Ask</button>
        <output id="result">{result}</output>
      </div>
    )
  }

  it('resolves true when the confirm button is pressed', async () => {
    render(<ConfirmProvider><ConfirmHarness /></ConfirmProvider>)
    click(document.getElementById('ask'))
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Delete run?')
    // a destructive dialog starts on the safe action
    expect((document.activeElement as HTMLElement).textContent).toBe('Cancel')

    await act(async () => { byText('button', 'Delete')!.click(); await Promise.resolve() })
    expect(document.getElementById('result')!.textContent).toBe('true')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('resolves false on cancel and on Escape', async () => {
    render(<ConfirmProvider><ConfirmHarness /></ConfirmProvider>)
    click(document.getElementById('ask'))
    await act(async () => { byText('button', 'Cancel')!.click(); await Promise.resolve() })
    expect(document.getElementById('result')!.textContent).toBe('false')

    click(document.getElementById('ask'))
    await act(async () => { key(document, { key: 'Escape' }); await Promise.resolve() })
    expect(document.getElementById('result')!.textContent).toBe('false')
  })

  it('falls back to window.confirm when no provider is mounted', async () => {
    const spy = vi.fn(() => false)
    vi.stubGlobal('confirm', spy)
    function Bare() {
      const confirm = useConfirm()
      const [result, setResult] = useState('none')
      return <button type="button" id="ask" onClick={async () => setResult(String(await confirm({ title: 'Sure?' })))}>Ask</button>
    }
    render(<Bare />)
    await act(async () => { document.getElementById('ask')!.click(); await Promise.resolve() })
    expect(spy).toHaveBeenCalledWith('Sure?')
  })
})

/* ───────────────────────── Toasts, progress, misc ───────────────────────── */

describe('feedback primitives', () => {
  function ToastHarness() {
    const { toast } = useToast()
    return (
      <div>
        <button type="button" id="err" onClick={() => toast('Save failed', 'error', 'boom')}>err</button>
        <button type="button" id="dup" onClick={() => { toast('Copied', 'success'); toast('Copied', 'success') }}>dup</button>
      </div>
    )
  }

  it('announces errors assertively and de-duplicates repeats', () => {
    render(<ToastProvider><ToastHarness /></ToastProvider>)
    click(document.getElementById('err'))
    const alert = document.querySelector('[role="alert"]')!
    expect(alert.textContent).toContain('Save failed')
    expect(alert.textContent).toContain('boom')

    click(document.getElementById('dup'))
    const statuses = [...document.querySelectorAll('[role="status"]')]
    expect(statuses.filter((n) => n.textContent?.includes('Copied'))).toHaveLength(1)
  })

  it('gives the progress bar an accessible name and value', () => {
    render(<><Progress value={42} /><Progress value={120} label="Storage used" /></>)
    const bars = [...container.querySelectorAll('[role="progressbar"]')]
    expect(bars[0].getAttribute('aria-label')).toBe('Progress')
    expect(bars[0].getAttribute('aria-valuenow')).toBe('42')
    expect(bars[1].getAttribute('aria-label')).toBe('Storage used')
    expect(bars[1].getAttribute('aria-valuenow')).toBe('100')
  })

  it('renders an empty state with its action', () => {
    render(<EmptyState icon="clock" title="No runs yet" action={<Button>Generate</Button>}>Every generation is logged here.</EmptyState>)
    expect(container.textContent).toContain('No runs yet')
    expect(byText('button', 'Generate')).toBeTruthy()
  })

  it('exposes banner, checkbox and icon-button names', () => {
    render(
      <>
        <Banner tone="warn" title="Not behind Access">Set the variables.</Banner>
        <Checkbox checked={false} onChange={() => {}} label="Select file" hideLabel />
        <Checkbox checked onChange={() => {}} label="All files" indeterminate />
        <IconButton icon="trash" label="Delete run" />
      </>,
    )
    expect(container.querySelector('[role="status"]')!.textContent).toContain('Not behind Access')
    const boxes = [...container.querySelectorAll('[role="checkbox"]')]
    expect(boxes[0].getAttribute('aria-checked')).toBe('false')
    expect(boxes[0].textContent).toBe('Select file')
    expect(boxes[1].getAttribute('aria-checked')).toBe('mixed')
    expect(container.querySelector('button[aria-label="Delete run"]')).toBeTruthy()
  })

  it('copies with a confirmation', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    render(<ToastProvider><CopyButton text="https://cdn/x.png" label="Copy URL" /></ToastProvider>)
    await act(async () => { container.querySelector('button')!.click(); await Promise.resolve() })
    expect(writeText).toHaveBeenCalledWith('https://cdn/x.png')
    expect(document.body.textContent).toContain('Copy URL — copied')
  })
})

/* ───────────────────────── Icon ───────────────────────── */

describe('Icon', () => {
  it('knows every name the app uses and warns once about a typo', () => {
    for (const name of ['play', 'clock', 'palette', 'folder', 'grid', 'settings', 'minus', 'star', 'copy', 'trash', 'download', 'upload', 'refresh', 'search', 'eye', 'key', 'cloud', 'bolt', 'link', 'external', 'chevronDown', 'chevronRight', 'sparkles', 'image', 'video', 'audio', 'file', 'check', 'x', 'plus', 'alert', 'info', 'text', 'terminal', 'wand', 'rocket', 'menu', 'dot', 'cube', 'stop', 'filter']) {
      expect(hasIcon(name), name).toBe(true)
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    render(<><Icon name="definitely-not-an-icon" /><Icon name="definitely-not-an-icon" /></>)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('definitely-not-an-icon')
    // the fallback glyph is still drawn, so a typo is never a blank box
    expect(container.querySelectorAll('svg path')).toHaveLength(2)
    expect(container.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true')
  })
})
