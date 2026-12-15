/**
 * Renders a model reply's Markdown as React elements (never raw HTML, so a reply cannot inject markup).
 * Covers what chat models write: headings, bold/italic/strike, inline and fenced code, lists, quotes, rules,
 * links (http(s), mailto and same-site only) and GFM tables, which scroll sideways instead of breaking.
 * shortcut: nested lists render flat, and HTML tags show as text; use react-markdown if replies need more.
 */
import type { ReactNode } from 'react'

const SAFE_URL = /^(https?:\/\/|mailto:|\/(?!\/)|#)/i
const INLINE = /(`[^`\n]+`|\*\*[^*\n]+?\*\*|__[^_\n]+?__|~~[^~\n]+?~~|\*[^*\s][^*\n]*?\*|\[[^\]\n]+\]\([^)\s]+\))/g

function inline(text: string, key = ''): ReactNode[] {
  return text.split(INLINE).map((part, i) => {
    const k = `${key}${i}`
    if (!part) return null
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={k}>{part.slice(1, -1)}</code>
    if ((part.startsWith('**') || part.startsWith('__')) && part.length > 4) return <strong key={k}>{inline(part.slice(2, -2), k)}</strong>
    if (part.startsWith('~~') && part.length > 4) return <del key={k}>{inline(part.slice(2, -2), k)}</del>
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) return <em key={k}>{inline(part.slice(1, -1), k)}</em>
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part)
    if (link) {
      return SAFE_URL.test(link[2]) ? (
        <a key={k} href={link[2]} target="_blank" rel="noreferrer noopener">
          {inline(link[1], k)}
        </a>
      ) : (
        link[1]
      )
    }
    return part
  })
}

const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/
const cells = (row: string) =>
  row
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'))

const BULLET = /^\s*[-*+]\s+(.*)$/
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: ReactNode[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const k = `b${i}`

    if (!line.trim()) {
      i++
      continue
    }

    const fence = /^\s*(```|~~~)\s*([\w+-]*)/.exec(line)
    if (fence) {
      const body: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++])
      i++ // closing fence (absent while a reply is still streaming)
      blocks.push(
        <pre key={k} className="chat-md__code" data-lang={fence[2] || undefined}>
          <code>{body.join('\n')}</code>
        </pre>,
      )
      continue
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
      const head = cells(line)
      const align = cells(lines[i + 1]).map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : undefined))
      const rows: string[][] = []
      i += 2
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]))
      blocks.push(
        <div key={k} className="chat-md__table" tabIndex={0} role="region" aria-label="Table">
          <table>
            <thead>
              <tr>{head.map((c, j) => <th key={j} style={{ textAlign: align[j] }}>{inline(c, `${k}h${j}`)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {head.map((_, j) => <td key={j} style={{ textAlign: align[j] }}>{inline(r[j] ?? '', `${k}r${ri}c${j}`)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      continue
    }

    const heading = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (heading) {
      const Tag = heading[1].length <= 2 ? 'h3' : 'h4'
      blocks.push(<Tag key={k} className="chat-md__h">{inline(heading[2], k)}</Tag>)
      i++
      continue
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push(<hr key={k} />)
      i++
      continue
    }

    const listRe = BULLET.test(line) ? BULLET : NUMBERED.test(line) ? NUMBERED : null
    if (listRe) {
      const items: string[] = []
      const start = Number(/^\s*(\d+)/.exec(line)?.[1] ?? 1)
      while (i < lines.length && listRe.test(lines[i])) items.push(listRe.exec(lines[i++])![1])
      const List = listRe === BULLET ? 'ul' : 'ol'
      blocks.push(
        <List key={k} start={List === 'ol' && start !== 1 ? start : undefined}>
          {items.map((it, j) => <li key={j}>{inline(it, `${k}i${j}`)}</li>)}
        </List>,
      )
      continue
    }

    if (/^\s*>/.test(line)) {
      const quote: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ''))
      blocks.push(<blockquote key={k}>{inline(quote.join(' '), k)}</blockquote>)
      continue
    }

    const para: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|~~~|#{1,6}\s|>)/.test(lines[i]) &&
      !BULLET.test(lines[i]) &&
      !NUMBERED.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]))
    ) {
      para.push(lines[i++])
    }
    if (para.length === 0) para.push(lines[i++]) // always advance
    blocks.push(
      <p key={k}>
        {para.map((p, j) => (
          <span key={j}>
            {j > 0 && <br />}
            {inline(p, `${k}l${j}`)}
          </span>
        ))}
      </p>,
    )
  }
  return <div className="chat-md">{blocks}</div>
}
