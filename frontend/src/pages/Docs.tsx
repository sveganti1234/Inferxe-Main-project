import { useEffect, useMemo, useState } from 'react'
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, ArrowRight, Check, ChevronDown, ChevronRight, Clock, Copy, FileText, Search } from 'lucide-react'
import { DOC_GROUPS, DOC_PAGES, DOCS_UPDATED, type DocBlock, type DocPage, type DocProduct } from '../data/docs'
import { usePageMeta } from '../lib/hooks'
import '../styles/docs.css'

const PAGES = new Map(DOC_PAGES.map((p) => [p.slug, p]))
const PRODUCTS: { id: DocProduct; label: string }[] = [
  { id: 'gpu', label: 'GPU Docs' },
  { id: 'llm', label: 'LLM Docs' },
]
// App remounts the page on every path change, so the tab a reader chose lives here, not in component state.
let lastProduct: DocProduct = 'gpu'
/** The product's own groups plus the shared ones (no product), in sidebar order. */
const groupsFor = (product: DocProduct) => DOC_GROUPS.filter((g) => !g.product || g.product === product)
// Reading order = sidebar order, skipping "soon" items (they have no page).
const orderFor = (product: DocProduct) => groupsFor(product).flatMap((g) => g.items.filter((i) => !i.soon).map((i) => i.slug))

function words(page: DocPage) {
  let n = page.lead.split(/\s+/).length
  for (const s of page.sections)
    for (const b of s.blocks) {
      const text = 'shot' in b ? '' : 'p' in b ? b.p : 'note' in b ? b.note : 'list' in b ? b.list.join(' ') : 'table' in b ? b.table.rows.flat().join(' ') : ''
      n += text.split(/\s+/).length
    }
  return n
}

function CodeBlock({ code, lang, title }: { code: string; lang: string; title?: string }) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    })
  }
  return (
    <div className="docs-code">
      <div className="docs-code__bar">
        <span className="docs-code__dots" aria-hidden>
          <i /> <i /> <i />
        </span>
        <span className="docs-code__title">{title ?? lang}</span>
        <button type="button" className="docs-code__copy" onClick={copy} aria-label={copied ? 'Copied' : 'Copy code'}>
          {copied ? <Check size={14} /> : <Copy size={14} />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  )
}

/** Screenshot in a browser window, with the page's path in the address bar. */
function Shot({ shot, url, alt }: { shot: string; url: string; alt: string }) {
  return (
    <figure className="docs-shot">
      <div className="docs-shot__bar">
        <span className="docs-code__dots" aria-hidden>
          <i /> <i /> <i />
        </span>
        <span className="docs-shot__url">inferxe{url === '/' ? '' : url}</span>
      </div>
      <img src={shot} alt={alt} loading="lazy" width={1280} height={800} />
    </figure>
  )
}

function Block({ block }: { block: DocBlock }) {
  if ('p' in block) return <p>{block.p}</p>
  if ('shot' in block) return <Shot {...block} />
  if ('note' in block) return <div className="docs-note">{block.note}</div>
  if ('list' in block)
    return (
      <ul>
        {block.list.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    )
  if ('code' in block) return <CodeBlock {...block} />
  return (
    <div className="docs-table">
      <table>
        <thead>
          <tr>
            {block.table.head.map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.table.rows.map((row) => (
            <tr key={row[0]}>
              {row.map((cell, i) => (
                <td key={i}>{i === 0 ? <code>{cell}</code> : cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Sidebar({ current, product, onPick }: { current: string; product: DocProduct; onPick: (p: DocProduct) => void }) {
  const [query, setQuery] = useState('')
  const [closed, setClosed] = useState<Record<string, boolean>>({})
  const q = query.trim().toLowerCase()
  const groups = groupsFor(product).map((g) => ({ ...g, items: g.items.filter((i) => !q || i.title.toLowerCase().includes(q)) })).filter(
    (g) => g.items.length,
  )

  return (
    <aside className="docs-side" aria-label="Documentation">
      <div className="docs-switch" role="group" aria-label="Documentation product">
        {PRODUCTS.map((p) => (
          <button key={p.id} type="button" aria-pressed={p.id === product} className={p.id === product ? 'is-active' : ''} onClick={() => onPick(p.id)}>
            {p.label}
          </button>
        ))}
      </div>
      <label className="docs-search">
        <Search size={15} aria-hidden />
        <input type="search" placeholder="Search docs" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search docs" />
      </label>
      <p className="docs-side__meta">Updated {DOCS_UPDATED}</p>

      {groups.map((g) => {
        const isClosed = !q && closed[g.title]
        return (
          <div key={g.title} className="docs-group">
            <button
              type="button"
              className="docs-group__title"
              aria-expanded={!isClosed}
              onClick={() => setClosed((c) => ({ ...c, [g.title]: !c[g.title] }))}
            >
              {g.title}
              <ChevronDown size={15} className={isClosed ? 'is-closed' : ''} aria-hidden />
            </button>
            {!isClosed && (
              <ul className="docs-group__items">
                {g.items.map((i) => (
                  <li key={i.slug}>
                    {i.soon ? (
                      <span className="docs-link is-soon" aria-disabled="true">
                        {i.title}
                        <span className="docs-soon">Soon</span>
                      </span>
                    ) : (
                      <Link to={`/docs/${i.slug}`} className={`docs-link${i.slug === current ? ' is-active' : ''}`} aria-current={i.slug === current ? 'page' : undefined}>
                        {i.title}
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )
      })}
      {!groups.length && <p className="docs-side__empty">No pages match “{query}”.</p>}
    </aside>
  )
}

/** "On this page": highlights the section currently in view. */
function Toc({ page }: { page: DocPage }) {
  const [active, setActive] = useState(page.sections[0]?.id)
  useEffect(() => {
    setActive(page.sections[0]?.id)
    if (typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (entries) => {
        const hit = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0]
        if (hit) setActive(hit.target.id)
      },
      { rootMargin: '-90px 0px -65% 0px' },
    )
    page.sections.forEach((s) => {
      const el = document.getElementById(s.id)
      if (el) io.observe(el)
    })
    return () => io.disconnect()
  }, [page])

  return (
    <nav className="docs-toc" aria-label="On this page">
      <p className="docs-toc__title">On this page</p>
      <ul>
        {page.sections.map((s) => (
          <li key={s.id}>
            <button
              type="button"
              className={s.id === active ? 'is-active' : ''}
              onClick={() => document.getElementById(s.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            >
              {s.title}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  )
}

export default function Docs() {
  const { slug } = useParams()
  const page = slug ? PAGES.get(slug) : undefined
  const navigate = useNavigate()
  const owner = useMemo(() => DOC_GROUPS.find((g) => g.items.some((i) => i.slug === slug)), [slug])
  const group = owner?.title
  // A product page sets the tab; a shared page keeps the tab the reader was on.
  const [picked, setPicked] = useState<DocProduct>(lastProduct)
  const product = owner?.product ?? picked
  useEffect(() => {
    lastProduct = product
  }, [product])
  const pick = (p: DocProduct) => {
    lastProduct = p
    setPicked(p)
    // Leaving a page of the other product: open the first page that belongs to the picked one.
    if (owner?.product && owner.product !== p) {
      const first = DOC_GROUPS.find((g) => g.product === p)?.items.find((i) => !i.soon)
      if (first) navigate(`/docs/${first.slug}`)
    }
  }
  usePageMeta(page ? `${page.title} · Docs` : 'Docs', page?.lead ?? 'Inferxe documentation.')

  if (!page) return <Navigate to="/docs/quick-start" replace />

  const ORDER = orderFor(product)
  const at = ORDER.indexOf(page.slug)
  const prev = at > 0 ? PAGES.get(ORDER[at - 1]) : undefined
  const next = at < ORDER.length - 1 ? PAGES.get(ORDER[at + 1]) : undefined
  const minutes = Math.max(1, Math.round(words(page) / 200))

  return (
    <div className="container docs">
      <Sidebar current={page.slug} product={product} onPick={pick} />

      <article className="docs-article">
        <nav className="docs-crumbs" aria-label="Breadcrumb">
          <Link to="/docs">Docs</Link>
          <ChevronRight size={14} aria-hidden />
          <span>{group}</span>
        </nav>
        <h1 className="docs-title">{page.title}</h1>
        <p className="docs-lead">{page.lead}</p>
        <div className="docs-meta">
          <span>
            <Clock size={15} aria-hidden /> {minutes} min read
          </span>
          {page.steps && (
            <span>
              <FileText size={15} aria-hidden /> {page.sections.length} steps
            </span>
          )}
        </div>

        <div className={page.steps ? 'docs-body docs-body--steps' : 'docs-body'}>
          {page.sections.map((s, i) => (
            <section key={s.id} id={s.id} className="docs-section">
              <h2>
                {page.steps && <span className="docs-step">{i + 1}</span>}
                {s.title}
              </h2>
              <div className="docs-section__body">
                {s.blocks.map((b, j) => (
                  <Block key={j} block={b} />
                ))}
              </div>
            </section>
          ))}
        </div>

        <nav className="docs-pager" aria-label="More docs">
          {prev ? (
            <Link to={`/docs/${prev.slug}`} className="docs-pager__link">
              <small>
                <ArrowLeft size={13} aria-hidden /> Previous
              </small>
              {prev.title}
            </Link>
          ) : (
            <span />
          )}
          {next && (
            <Link to={`/docs/${next.slug}`} className="docs-pager__link docs-pager__link--next">
              <small>
                Next <ArrowRight size={13} aria-hidden />
              </small>
              {next.title}
            </Link>
          )}
        </nav>
      </article>

      <Toc page={page} />
    </div>
  )
}
