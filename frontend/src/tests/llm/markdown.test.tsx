import { describe, it, expect, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Markdown } from '../../features/llm/components/Markdown'

let root: Root | null = null
afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
})
function render(text: string) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
    root.render(<Markdown text={text} />)
  })
  return host
}

describe('chat reply Markdown', () => {
  it('shows bold, headings and lists without the raw stars', () => {
    const el = render('**Tips and Recommendations**\n\n- Carry **cash**\n- Try *ramen*\n\n## Day 1\n1. Tokyo\n2. Kyoto')
    expect(el.textContent).not.toContain('*')
    expect(el.querySelector('strong')?.textContent).toBe('Tips and Recommendations')
    expect(el.querySelectorAll('ul li')).toHaveLength(2)
    expect(el.querySelector('em')?.textContent).toBe('ramen')
    expect(el.querySelector('h3')?.textContent).toBe('Day 1')
    expect(el.querySelectorAll('ol li')).toHaveLength(2)
  })

  it('renders a table as a table, with alignment, inside a scrolling box', () => {
    const el = render('Prices:\n\n| City | Cost |\n|:-----|-----:|\n| Tokyo | **¥10,000** |\n| Kyoto | ¥8,000 |\n\nDone.')
    const table = el.querySelector('.chat-md__table table')!
    expect(table).not.toBeNull()
    expect([...table.querySelectorAll('th')].map((t) => t.textContent)).toEqual(['City', 'Cost'])
    expect(table.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(table.querySelector('tbody td:last-child')?.getAttribute('style')).toContain('right')
    expect(table.querySelector('strong')?.textContent).toBe('¥10,000')
    expect(el.textContent).not.toContain('|')
  })

  it('keeps code as typed and never turns unsafe links or HTML into markup', () => {
    const el = render('Run `npm i`:\n```bash\necho **not bold**\n```\n[bad](javascript:alert(1)) [ok](https://inferxe.com) <img src=x onerror=alert(1)>')
    expect(el.querySelector('pre code')?.textContent).toBe('echo **not bold**')
    expect(el.querySelector('p code')?.textContent).toBe('npm i')
    expect(el.querySelectorAll('a')).toHaveLength(1)
    expect(el.querySelector('a')?.getAttribute('href')).toBe('https://inferxe.com')
    expect(el.querySelector('img')).toBeNull()
    expect(el.textContent).toContain('<img')
  })

  it('renders a half-streamed reply without crashing', () => {
    const el = render('| A | B |\n|---|---|\n| 1 |')
    expect(el.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(render('```py\nprint(1').querySelector('pre')?.textContent).toBe('print(1')
  })
})
