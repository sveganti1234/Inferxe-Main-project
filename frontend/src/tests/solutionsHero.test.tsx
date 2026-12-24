import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import Solutions from '../pages/Solutions'
import { mapRunwayProgressToStage } from '../components/solutions/AudienceChapters'
import { mapJourneyProgressToStage } from '../components/solutions/GpuMissionMap'

let root: Root | null = null
let host: HTMLDivElement
let rafSpy: ReturnType<typeof vi.spyOn>

function stubMatchMedia(reducedMotion: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
}

async function renderSolutions(reducedMotion = false) {
  stubMatchMedia(reducedMotion)
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host)
    root.render(
      <MemoryRouter initialEntries={['/solutions']}>
        <Solutions />
      </MemoryRouter>,
    )
  })
}

beforeEach(() => {
  class NoopObserver {
    observe() { }
    unobserve() { }
    disconnect() { }
    takeRecords() { return [] }
  }
  vi.stubGlobal('IntersectionObserver', NoopObserver)
  vi.stubGlobal('ResizeObserver', NoopObserver)
  rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1)
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => { })
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('Solutions Hero — Emerald Energy Sphere', () => {
  it('preserves breadcrumb, eyebrow, heading, description, CTA links and omits stock hero photo and node diagram', async () => {
    await renderSolutions(false)

    const hero = host.querySelector('.solutions-hero')
    expect(hero).not.toBeNull()
    expect(hero?.querySelector('.crumbs')?.textContent).toContain('Home')
    expect(hero?.querySelector('.crumbs')?.textContent).toContain('Solutions')
    expect(hero?.querySelector('.eyebrow')?.textContent).toBe('Solutions')

    const compactTitle = (hero?.querySelector('.page-hero__title')?.textContent ?? '').replace(/\s+/g, '')
    expect(compactTitle).toBe('Intelligencemeetsinfrastructure.')
    expect(hero?.querySelector('.lead')?.textContent).toBe(
      'One unified platform to discover, compare and access powerful AI models and GPU infrastructure. Simplify LLM inference, explore compute resources, and find the right solutions to build, run and scale your AI workloads.',
    )

    const links = Array.from(hero?.querySelectorAll('.page-hero__actions a') ?? []).map((a) => ({
      text: a.textContent?.trim(),
      href: a.getAttribute('href'),
    }))
    expect(links).toEqual([
      { text: 'Request access', href: '/contact' },
      { text: 'Explore solutions', href: '#solutions-overview' },
    ])

    // Old photograph, five-node GPU diagram, tooltips and fake metrics stay absent
    expect(hero?.querySelector('.page-hero__bg img')).toBeNull()
    expect(hero?.querySelector('[src="/images/team.webp"]')).toBeNull()
    expect(hero?.querySelector('.gpu-net')).toBeNull()
    expect(hero?.textContent).not.toContain('INFERXE INTELLIGENCE')
    expect(hero?.textContent).not.toContain('COST OPTIMIZATION')
  })

  it('renders volumetric emerald atmosphere, light rays, energy waves and 3D sphere canvas', async () => {
    await renderSolutions(false)

    const universe = host.querySelector('.cdu')
    expect(universe).not.toBeNull()
    expect(universe?.getAttribute('aria-hidden')).toBe('true')
    expect(universe?.querySelector('.cdu__fog')).not.toBeNull()
    expect(universe?.querySelector('.cdu__rays')).not.toBeNull()
    expect(universe?.querySelector('.cdu__core-bloom')).not.toBeNull()
    expect(universe?.querySelector('.cdu__core-heart')).not.toBeNull()
    expect(universe?.querySelectorAll('.cdu__wave').length).toBe(2)
    expect(universe?.querySelector('canvas.cdu__canvas')).not.toBeNull()
    expect(universe?.querySelector('.cdu__scrim')).not.toBeNull()

    // Downstream Solutions sections remain intact
    expect(host.textContent).toContain('One platform. Four possibilities.')
    expect(host.textContent).toContain('Everything your AI workflow needs.')
  })

  it('draws a static 3D energy sphere under prefers-reduced-motion without scheduling continuous animation frames', async () => {
    const gradStub = { addColorStop: vi.fn() }
    const ctxStub = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      createRadialGradient: vi.fn(() => gradStub),
      createLinearGradient: vi.fn(() => gradStub),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      arc: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      clip: vi.fn(),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctxStub as unknown as CanvasRenderingContext2D)

    await renderSolutions(true)
    expect(rafSpy).not.toHaveBeenCalled()
    expect(ctxStub.clearRect).toHaveBeenCalledTimes(1)
    expect(ctxStub.createRadialGradient).toHaveBeenCalled()
    expect(ctxStub.clip).toHaveBeenCalled()

    await act(async () => { root?.unmount() })
    document.body.replaceChildren()
    rafSpy.mockClear()

    await renderSolutions(false)
    expect(rafSpy).toHaveBeenCalledTimes(1)
  })
})

describe('Solutions — Inferxe ecosystem chapters', () => {
  it('renders four chapters with preserved content, status badges, unique visuals and real CTA links', async () => {
    await renderSolutions(false)

    const section = host.querySelector('.eco')!
    expect(section.querySelector('.eco__eyebrow')?.textContent).toBe('The Inferxe ecosystem')
    expect(section.querySelector('.eco__lead')?.textContent).toBe(
      'From discovering AI models and accessing LLM inference to comparing GPU infrastructure and scaling compute, Inferxe brings everything together for every kind of AI workload.',
    )
    const chapters = Array.from(section.querySelectorAll('.chapter'))
    expect(chapters.map((c) => c.querySelector('.chapter__title')?.textContent)).toEqual(['Developers', 'Enterprises', 'Applications', 'Researchers'])
    expect(chapters.map((c) => c.querySelector('.chapter__headline')?.textContent)).toEqual([
      'Build without infrastructure complexity.',
      'Scale AI with control and confidence.',
      'Power applications with unified AI access.',
      'Make every AI experiment meaningful.',
    ])
    expect(chapters.map((c) => c.querySelector('.chapter__num')?.textContent)).toEqual(['01', '02', '03', '04'])
    expect(section.querySelector('img')).toBeNull()

    const visuals = chapters.map((c) => c.querySelector('svg.viz')?.getAttribute('class'))
    expect(new Set(visuals).size).toBe(4)
    for (const c of chapters) expect(c.querySelectorAll('.chapter__points li').length).toBe(3)

    // Future capabilities keep their status labels
    const statuses = Array.from(section.querySelectorAll('.chapter__status')).map((s) => s.textContent)
    expect(statuses).toEqual(['planned', 'enterprise phase', 'planned', 'in progress', 'in progress'])

    const ctas = chapters.map((c) => {
      const a = c.querySelector('a.chapter__cta')!
      return [a.textContent, a.getAttribute('href')]
    })
    expect(ctas).toEqual([
      ['Developer Hub', '/developers'],
      ['Security & governance', '/security'],
      ['API documentation', '/docs'],
      ['GPU catalogue & benchmarks', '/gpus'],
    ])
  })

  it('moves between chapters with arrows, markers and the keyboard and updates the progress count', async () => {
    await renderSolutions(false)
    const section = host.querySelector('.eco')!
    const count = () => section.querySelector('.eco__count')?.textContent?.replace(/\s+/g, '')
    const prev = section.querySelector<HTMLButtonElement>('[aria-label="Previous chapter"]')!
    const next = section.querySelector<HTMLButtonElement>('[aria-label="Next chapter"]')!

    expect(count()).toBe('01/04')
    expect(prev.disabled).toBe(true)

    await act(async () => next.click())
    expect(count()).toBe('02/04')
    expect(section.querySelectorAll('.chapter')[1].getAttribute('data-current')).toBe('true')

    const markers = section.querySelectorAll<HTMLButtonElement>('.eco__marker')
    await act(async () => markers[3].click())
    expect(count()).toBe('04/04')
    expect(markers[3].getAttribute('aria-current')).toBe('true')
    expect(next.disabled).toBe(true)

    const track = section.querySelector<HTMLDivElement>('.eco__track')!
    await act(async () => {
      track.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    })
    expect(count()).toBe('03/04')
  })

  it('pins on desktop, maps downward/upward vertical scroll smoothly across all four audience chapters, clamps fast scroll, and disables pinning on mobile', async () => {
    const rafQueue: FrameRequestCallback[] = []
    rafSpy.mockImplementation((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})

    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(min-width: 901px) and (min-height: 640px)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))

    host = document.createElement('div')
    document.body.appendChild(host)
    await act(async () => {
      root = createRoot(host)
      root.render(
        <MemoryRouter initialEntries={['/solutions']}>
          <Solutions />
        </MemoryRouter>,
      )
    })

    const section = host.querySelector<HTMLElement>('.eco')!
    const pin = section.querySelector<HTMLElement>('.eco__pin')!
    const track = section.querySelector<HTMLDivElement>('.eco__track')!
    const chapters = Array.from(section.querySelectorAll<HTMLElement>('.chapter'))
    const count = () => section.querySelector('.eco__count')?.textContent?.replace(/\s+/g, '')

    expect(section.getAttribute('data-scroll-pinned')).toBe('true')
    expect(track.getAttribute('data-scroll-pinned')).toBe('true')

    // Geometry: pinHeight = 800, sectionHeight = 3200 => scrollable runway = 2400px, navTop = 72
    let sectionTop = 320 // above sticky start (entering from above)
    vi.spyOn(section, 'getBoundingClientRect').mockImplementation(
      () => ({ top: sectionTop, height: 3200, bottom: sectionTop + 3200, left: 0, right: 1280, width: 1280, x: 0, y: sectionTop, toJSON: () => {} }) as DOMRect,
    )
    vi.spyOn(pin, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 72, height: 800, bottom: 872, left: 0, right: 1280, width: 1280, x: 0, y: 72, toJSON: () => {} }) as DOMRect,
    )
    Object.defineProperty(track, 'clientWidth', { configurable: true, value: 980 })
    Object.defineProperty(track, 'scrollWidth', { configurable: true, value: 3440 }) // maxScroll = 2460
    chapters.forEach((ch, idx) => {
      Object.defineProperty(ch, 'offsetLeft', { configurable: true, value: idx * 820 })
    })

    const flushRaf = async (maxTicks = 45) => {
      let ticks = 0
      while (rafQueue.length > 0 && ticks < maxTicks) {
        const cb = rafQueue.shift()!
        ticks += 1
        await act(async () => {
          cb(ticks * 16)
        })
      }
    }

    const scrollToFraction = async (u: number) => {
      sectionTop = 72 - u * 2400
      await act(async () => {
        window.dispatchEvent(new Event('scroll'))
      })
      await flushRaf()
    }

    // 1. Entering from above: clamps at 01/04 Developers
    await scrollToFraction(-0.1)
    expect(count()).toBe('01/04')
    expect(track.scrollLeft).toBe(0)

    // 2. Scroll DOWN through all 4 chapters
    await scrollToFraction(0.39)
    expect(count()).toBe('02/04')
    expect(Math.abs(track.scrollLeft - 820)).toBeLessThan(5)

    await scrollToFraction(0.73)
    expect(count()).toBe('03/04')
    expect(Math.abs(track.scrollLeft - 1640)).toBeLessThan(5)

    await scrollToFraction(0.97)
    expect(count()).toBe('04/04')
    expect(Math.abs(track.scrollLeft - 2460)).toBeLessThan(5)
    await act(async () => {})
    await flushRaf()
    expect(track.getAttribute('data-at-end')).toBe('true')

    // 3. Past runway end (released to next section): remains settled cleanly at 04/04 Researchers
    await scrollToFraction(1.25)
    expect(count()).toBe('04/04')

    // 4. Reverse scroll UP: Researchers -> Applications -> Enterprises -> Developers
    await scrollToFraction(0.73)
    expect(count()).toBe('03/04')

    await scrollToFraction(0.39)
    expect(count()).toBe('02/04')

    await scrollToFraction(0.04)
    expect(count()).toBe('01/04')
    expect(Math.abs(track.scrollLeft)).toBeLessThan(5)

    // 5. Leaving upward past section top: stays cleanly at 01/04
    await scrollToFraction(-0.2)
    expect(count()).toBe('01/04')

    // 6. Fast scroll step clamping: jumping straight from u = 0.04 -> u = 0.97 steps boundedly in frame 1 instead of teleporting 2460px
    rafQueue.length = 0
    sectionTop = 72 - 0.97 * 2400
    await act(async () => {
      window.dispatchEvent(new Event('scroll'))
    })
    const firstFrame = rafQueue.shift()!
    await act(async () => {
      firstFrame(16)
    })
    expect(track.scrollLeft).toBeGreaterThan(0)
    expect(track.scrollLeft).toBeLessThan(300) // capped step (~6.5% of maxScroll = ~160px) rather than jumping straight to 2460px

    await flushRaf()
    expect(count()).toBe('04/04')

    // 7. Clicking marker syncs vertical runway scrollTo when pinned
    const markers = section.querySelectorAll<HTMLButtonElement>('.eco__marker')
    await act(async () => {
      markers[1].click()
    })
    expect(scrollToSpy).toHaveBeenCalled()

    // Piecewise plateau verification
    expect(mapRunwayProgressToStage(0.04)).toBe(0)
    expect(mapRunwayProgressToStage(0.39)).toBe(1)
    expect(mapRunwayProgressToStage(0.73)).toBe(2)
    expect(mapRunwayProgressToStage(0.97)).toBe(3)
  })
})

describe('Solutions — The GPU Journey', () => {
  it('renders header, three connected stage tabs, compact capability pair for CHOOSE and omits old 6-card map & GPU chip', async () => {
    await renderSolutions(false)

    const section = host.querySelector('.gj')!
    expect(section).not.toBeNull()
    expect(section.querySelector('.gmm-map')).toBeNull()
    expect(section.querySelector('.gmm-core')).toBeNull()
    expect(section.querySelectorAll('.gmm-card').length).toBe(0)

    expect(section.querySelector('.gj__eyebrow')?.textContent).toBe('The Inferxe workflow')
    expect(section.querySelector('.gj__title')?.textContent).toBe('Everything your AI workflow needs.')
    expect(section.querySelector('.gj__lead')?.textContent).toBe(
      'From discovering AI models and selecting the right compute to deploying inference workloads and managing infrastructure, bring your entire AI workflow together with Inferxe.',
    )

    expect(section.querySelector('.gj-rail')).not.toBeNull()
    const stages = Array.from(section.querySelectorAll<HTMLButtonElement>('.gj-stage'))
    expect(
      stages.map((s) => ({
        num: s.querySelector('.gj-stage__num')?.textContent,
        label: s.querySelector('.gj-stage__label')?.textContent,
        sub: s.querySelector('.gj-stage__sub')?.textContent,
      })),
    ).toEqual([
      { num: '01', label: 'CHOOSE', sub: 'Find the right models and compute.' },
      { num: '02', label: 'LAUNCH', sub: 'Bring your AI workloads to life.' },
      { num: '03', label: 'OPERATE', sub: 'Manage and scale with confidence.' },
    ])

    expect(stages[0].getAttribute('aria-selected')).toBe('true')
    expect(section.getAttribute('data-stage')).toBe('choose')

    expect(section.querySelectorAll('.gj-stage-pane').length).toBe(3)
    expect(section.querySelectorAll('.gj-card').length).toBe(6)
    const cards = Array.from(section.querySelectorAll('.gj-stage-pane[data-current="true"] .gj-card'))
    expect(cards.length).toBe(2)
    expect(cards.map((c) => c.querySelector('.gj-card__num')?.textContent)).toEqual(['01', '02'])
    expect(cards.map((c) => c.querySelector('.gj-card__title')?.textContent)).toEqual([
      'Model discovery',
      'GPU selection & cost estimation',
    ])
    expect(cards.map((c) => c.querySelector('.gj-card__desc')?.textContent)).toEqual([
      'Explore available AI models, compare capabilities and identify the right LLM for your workload.',
      'Compare GPU options, evaluate pricing and select compute resources based on performance and budget.',
    ])
    expect(cards.map((c) => c.querySelector('.gj-card__detail')?.textContent)).toEqual([
      'Model capabilities & comparison',
      'Pre-commit estimate',
    ])
    for (const card of cards) {
      expect(card.querySelector('.gj-card__icon svg')).not.toBeNull()
      expect(card.querySelector('.gj-card__border-glow')).not.toBeNull()
    }
  })

  it('switches stages via click and keyboard, shows LAUNCH and OPERATE capability cards with statuses, and respects reduced motion', async () => {
    await renderSolutions(true)

    const section = host.querySelector('.gj')!
    const stages = Array.from(section.querySelectorAll<HTMLButtonElement>('.gj-stage'))

    // Click 02 — LAUNCH
    await act(async () => {
      stages[1].click()
    })
    expect(stages[1].getAttribute('aria-selected')).toBe('true')
    expect(section.getAttribute('data-stage')).toBe('launch')

    const launchCards = Array.from(section.querySelectorAll('.gj-stage-pane[data-current="true"] .gj-card'))
    expect(launchCards.map((c) => c.querySelector('.gj-card__num')?.textContent)).toEqual(['03', '04'])
    expect(launchCards.map((c) => c.querySelector('.gj-card__title')?.textContent)).toEqual([
      'Managed deployment',
      'LLM inference',
    ])
    expect(launchCards.map((c) => c.querySelector('.gj-card__desc')?.textContent)).toEqual([
      'Deploy AI workloads on GPU infrastructure with simplified setup and configuration.',
      'Access deployed AI models through the console or unified inference APIs.',
    ])
    expect(launchCards.map((c) => c.querySelector('.gj-card__status')?.textContent)).toEqual([
      'Planned',
      'Planned',
    ])
    expect(launchCards.map((c) => c.querySelector('.gj-card__detail')?.textContent)).toEqual([
      'Docker + vLLM automation',
      'Console & OpenAI API',
    ])

    // ArrowRight -> 03 — OPERATE
    await act(async () => {
      stages[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(stages[2].getAttribute('aria-selected')).toBe('true')
    expect(section.getAttribute('data-stage')).toBe('operate')

    const operateCards = Array.from(section.querySelectorAll('.gj-stage-pane[data-current="true"] .gj-card'))
    expect(operateCards.map((c) => c.querySelector('.gj-card__num')?.textContent)).toEqual(['05', '06'])
    expect(operateCards.map((c) => c.querySelector('.gj-card__title')?.textContent)).toEqual([
      'Deployment lifecycle',
      'Provider comparison',
    ])
    expect(operateCards.map((c) => c.querySelector('.gj-card__desc')?.textContent)).toEqual([
      'Monitor workload status and manage running deployments throughout their lifecycle.',
      'Compare LLM and GPU providers based on availability, pricing and performance.',
    ])
    expect(operateCards.map((c) => c.querySelector('.gj-card__status')?.textContent ?? null)).toEqual([
      null,
      'Phase 2',
    ])
    expect(operateCards.map((c) => c.querySelector('.gj-card__detail')?.textContent)).toEqual([
      'Explicit stop states',
      'Unified adapter layer',
    ])

    // Home -> back to 01 — CHOOSE
    await act(async () => {
      stages[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    })
    expect(stages[0].getAttribute('aria-selected')).toBe('true')
    expect(section.getAttribute('data-stage')).toBe('choose')
  })

  it('pins on desktop independently, maps downward/upward vertical scroll across CHOOSE -> LAUNCH -> OPERATE, clamps fast scroll, and bypasses pin on mobile', async () => {
    const rafQueue: FrameRequestCallback[] = []
    rafSpy.mockImplementation((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})

    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(min-width: 901px) and (min-height: 640px)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))

    host = document.createElement('div')
    document.body.appendChild(host)
    await act(async () => {
      root = createRoot(host)
      root.render(
        <MemoryRouter initialEntries={['/solutions']}>
          <Solutions />
        </MemoryRouter>,
      )
    })

    const section = host.querySelector<HTMLElement>('.gj')!
    const pin = section.querySelector<HTMLElement>('.gj__pin')!
    const track = section.querySelector<HTMLDivElement>('.gj-track')!
    const panes = Array.from(section.querySelectorAll<HTMLElement>('.gj-stage-pane'))
    const stages = Array.from(section.querySelectorAll<HTMLButtonElement>('.gj-stage'))

    expect(section.getAttribute('data-scroll-pinned')).toBe('true')
    expect(track.getAttribute('data-scroll-pinned')).toBe('true')

    // Geometry: pinHeight = 800, sectionHeight = 2400 => scrollable runway = 1600px, navTop = 72
    let sectionTop = 300
    vi.spyOn(section, 'getBoundingClientRect').mockImplementation(
      () => ({ top: sectionTop, height: 2400, bottom: sectionTop + 2400, left: 0, right: 1280, width: 1280, x: 0, y: sectionTop, toJSON: () => {} }) as DOMRect,
    )
    vi.spyOn(pin, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 72, height: 800, bottom: 872, left: 0, right: 1280, width: 1280, x: 0, y: 72, toJSON: () => {} }) as DOMRect,
    )
    Object.defineProperty(track, 'clientWidth', { configurable: true, value: 1100 })
    Object.defineProperty(track, 'scrollWidth', { configurable: true, value: 3300 }) // maxScroll = 2200
    panes.forEach((p, idx) => {
      Object.defineProperty(p, 'offsetLeft', { configurable: true, value: idx * 1100 })
    })

    const flushRaf = async (maxTicks = 45) => {
      let ticks = 0
      while (rafQueue.length > 0 && ticks < maxTicks) {
        const cb = rafQueue.shift()!
        ticks += 1
        await act(async () => {
          cb(ticks * 16)
        })
      }
    }

    const scrollToFraction = async (u: number) => {
      sectionTop = 72 - u * 1600
      await act(async () => {
        window.dispatchEvent(new Event('scroll'))
      })
      await flushRaf()
    }

    // 1. Entering from above: lands on 01 CHOOSE
    await scrollToFraction(-0.1)
    expect(section.getAttribute('data-stage')).toBe('choose')
    expect(stages[0].getAttribute('aria-selected')).toBe('true')
    expect(track.scrollLeft).toBe(0)

    // 2. Scroll DOWN through LAUNCH -> OPERATE
    await scrollToFraction(0.49)
    expect(section.getAttribute('data-stage')).toBe('launch')
    expect(stages[1].getAttribute('aria-selected')).toBe('true')
    expect(Math.abs(track.scrollLeft - 1100)).toBeLessThan(5)

    await scrollToFraction(0.94)
    expect(section.getAttribute('data-stage')).toBe('operate')
    expect(stages[2].getAttribute('aria-selected')).toBe('true')
    expect(Math.abs(track.scrollLeft - 2200)).toBeLessThan(5)

    // 3. Past runway end (releasing downward to Compute Signature CTA): stays settled cleanly on OPERATE
    await scrollToFraction(1.2)
    expect(section.getAttribute('data-stage')).toBe('operate')

    // 4. Reverse scroll UP: OPERATE -> LAUNCH -> CHOOSE -> upward release
    await scrollToFraction(0.49)
    expect(section.getAttribute('data-stage')).toBe('launch')

    await scrollToFraction(0.05)
    expect(section.getAttribute('data-stage')).toBe('choose')
    expect(Math.abs(track.scrollLeft)).toBeLessThan(5)

    await scrollToFraction(-0.2)
    expect(section.getAttribute('data-stage')).toBe('choose')

    // 5. Fast scroll jump stays bounded per animation frame (does not jump 2200px in one tick)
    rafQueue.length = 0
    sectionTop = 72 - 0.94 * 1600
    await act(async () => {
      window.dispatchEvent(new Event('scroll'))
    })
    const firstFrameCallbacks = rafQueue.splice(0, rafQueue.length)
    await act(async () => {
      for (const cb of firstFrameCallbacks) cb(16)
    })
    expect(track.scrollLeft).toBeGreaterThan(0)
    expect(track.scrollLeft).toBeLessThan(260)

    await flushRaf()
    expect(section.getAttribute('data-stage')).toBe('operate')

    // 6. Clicking a stage button syncs vertical scroll position
    await act(async () => {
      stages[1].click()
    })
    expect(scrollToSpy).toHaveBeenCalled()

    expect(mapJourneyProgressToStage(0.05)).toBe(0)
    expect(mapJourneyProgressToStage(0.49)).toBe(1)
    expect(mapJourneyProgressToStage(0.94)).toBe(2)
  })
})

describe('Solutions — The Compute Signature', () => {
  it('renders signature headline, horizontal emerald signal trail, three minimal stops, CTAs and no cards or GPU art', async () => {
    await renderSolutions(false)

    const sig = host.querySelector('.csig')!
    expect(sig).not.toBeNull()
    expect(sig.querySelector('.ce__grid')).toBeNull()
    expect(sig.querySelector('.ce-scene')).toBeNull()
    expect(sig.querySelector('.ce-gpu-module')).toBeNull()
    expect(sig.querySelector('img')).toBeNull()

    expect(Array.from(sig.querySelectorAll('.csig__title-line')).map((el) => el.textContent)).toEqual([
      'Power every AI workload.',
      'Make your next move.',
    ])
    expect(sig.querySelector('.csig__lead')?.textContent).toBe(
      'From discovering AI models and accessing inference to finding the right GPU infrastructure, bring your AI workloads together through one intelligent platform.',
    )

    expect(sig.querySelector('.csig-ribbon__svg')).not.toBeNull()
    expect(sig.querySelectorAll('animateMotion').length).toBe(2)

    const stops = Array.from(sig.querySelectorAll('.csig-stop'))
    expect(
      stops.map((stop) => ({
        idx: stop.querySelector('.csig-stop__index')?.textContent,
        title: stop.querySelector('.csig-stop__title')?.textContent,
      })),
    ).toEqual([
      { idx: '01', title: 'LLM Inference' },
      { idx: '02', title: 'AI Model Workloads' },
      { idx: '03', title: 'GPU Infrastructure' },
    ])

    const actions = Array.from(sig.querySelectorAll<HTMLAnchorElement>('.csig__actions a')).map((a) => ({
      text: a.textContent?.trim(),
      href: a.getAttribute('href'),
    }))
    expect(actions).toEqual([
      { text: 'Request Access', href: '/contact' },
      { text: 'Explore the Platform', href: '/platform' },
    ])
  })

  it('highlights destination node on hover/focus without accordion panels and respects reduced motion', async () => {
    await renderSolutions(true)

    const sig = host.querySelector('.csig')!
    expect(sig.querySelectorAll('animateMotion').length).toBe(0)
    expect(sig.querySelectorAll('[role="tabpanel"]').length).toBe(0)

    const stops = Array.from(sig.querySelectorAll<HTMLElement>('.csig-stop'))
    const label = stops[1].querySelector<HTMLElement>('.csig-stop__label')!

    await act(async () => {
      label.focus()
    })
    expect(stops[1].classList.contains('is-hovered')).toBe(true)

    await act(async () => {
      label.blur()
    })
    expect(stops[1].classList.contains('is-hovered')).toBe(false)
  })
})
