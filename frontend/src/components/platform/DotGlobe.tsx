import { useEffect, useRef } from 'react'

/*
 * Dotted globe on a 2D canvas: rotates on its own, can be dragged, pauses off-screen.
 * shortcut: continents are coarse hand-drawn [lon, lat] outlines, fine at dot resolution; swap in real
 * Natural Earth data if the globe ever needs to be zoomed or show borders.
 */
const LAND: [number, number][][] = [
  // North America
  [
    [-165, 68],
    [-156, 71],
    [-140, 70],
    [-128, 70],
    [-115, 68],
    [-95, 72],
    [-82, 73],
    [-80, 63],
    [-92, 57],
    [-82, 55],
    [-78, 62],
    [-65, 60],
    [-56, 52],
    [-66, 45],
    [-70, 42],
    [-76, 38],
    [-76, 35],
    [-81, 31],
    [-80, 26],
    [-82, 26],
    [-84, 30],
    [-90, 29],
    [-97, 27],
    [-97, 22],
    [-92, 19],
    [-87, 21],
    [-88, 16],
    [-83, 15],
    [-83, 10],
    [-79, 9],
    [-80, 7],
    [-86, 11],
    [-92, 15],
    [-98, 16],
    [-105, 20],
    [-110, 24],
    [-112, 29],
    [-115, 31],
    [-117, 33],
    [-121, 35],
    [-124, 40],
    [-124, 46],
    [-125, 50],
    [-131, 54],
    [-137, 58],
    [-146, 61],
    [-152, 59],
    [-158, 57],
    [-165, 55],
    [-160, 59],
    [-166, 62],
  ],
  // Greenland
  [
    [-52, 60],
    [-43, 60],
    [-37, 65],
    [-22, 70],
    [-18, 77],
    [-20, 82],
    [-40, 83],
    [-60, 82],
    [-70, 78],
    [-58, 75],
    [-54, 70],
    [-52, 65],
  ],
  // South America
  [
    [-80, 9],
    [-76, 11],
    [-72, 12],
    [-62, 11],
    [-52, 5],
    [-50, 0],
    [-44, -2],
    [-35, -5],
    [-35, -9],
    [-39, -14],
    [-40, -21],
    [-48, -26],
    [-53, -33],
    [-58, -38],
    [-63, -41],
    [-65, -46],
    [-68, -51],
    [-70, -55],
    [-74, -52],
    [-74, -45],
    [-73, -37],
    [-71, -30],
    [-70, -18],
    [-76, -14],
    [-81, -6],
    [-80, -2],
    [-78, 3],
    [-78, 7],
  ],
  // Europe
  [
    [-10, 36],
    [-9, 43],
    [-2, 44],
    [-4, 48],
    [2, 51],
    [5, 53],
    [8, 55],
    [10, 58],
    [5, 62],
    [12, 66],
    [18, 70],
    [28, 71],
    [40, 68],
    [33, 66],
    [42, 64],
    [60, 69],
    [60, 55],
    [50, 47],
    [40, 47],
    [37, 45],
    [28, 41],
    [26, 40],
    [22, 37],
    [20, 40],
    [16, 38],
    [18, 40],
    [13, 45],
    [12, 44],
    [16, 41],
    [10, 44],
    [3, 43],
    [0, 39],
    [-5, 36],
  ],
  // Asia (with Arabia and India)
  [
    [60, 69],
    [70, 73],
    [80, 73],
    [100, 77],
    [112, 74],
    [130, 71],
    [150, 71],
    [170, 70],
    [180, 68],
    [180, 65],
    [170, 60],
    [160, 58],
    [156, 51],
    [162, 57],
    [150, 59],
    [142, 59],
    [136, 54],
    [141, 52],
    [140, 48],
    [132, 43],
    [129, 40],
    [127, 35],
    [126, 38],
    [122, 40],
    [121, 37],
    [119, 35],
    [122, 31],
    [120, 26],
    [117, 23],
    [110, 21],
    [108, 22],
    [106, 18],
    [109, 12],
    [105, 9],
    [103, 10],
    [100, 13],
    [99, 8],
    [103, 1],
    [100, 3],
    [98, 8],
    [98, 16],
    [94, 17],
    [92, 22],
    [90, 22],
    [87, 21],
    [80, 15],
    [78, 8],
    [76, 10],
    [73, 17],
    [72, 21],
    [67, 24],
    [62, 25],
    [57, 26],
    [56, 27],
    [52, 28],
    [49, 30],
    [48, 30],
    [50, 26],
    [52, 24],
    [56, 26],
    [57, 23],
    [59, 22],
    [55, 17],
    [52, 16],
    [45, 13],
    [43, 15],
    [39, 21],
    [35, 28],
    [34, 31],
    [36, 36],
    [30, 36],
    [27, 37],
    [26, 40],
    [28, 41],
    [37, 45],
    [40, 47],
    [50, 47],
    [60, 55],
  ],
  // Africa
  [
    [-17, 21],
    [-16, 28],
    [-10, 30],
    [-6, 36],
    [10, 37],
    [11, 33],
    [20, 31],
    [30, 31],
    [32, 31],
    [34, 28],
    [39, 20],
    [43, 12],
    [51, 12],
    [51, 10],
    [48, 5],
    [41, -2],
    [40, -10],
    [40, -16],
    [35, -22],
    [33, -26],
    [28, -33],
    [20, -35],
    [18, -32],
    [15, -27],
    [12, -18],
    [13, -12],
    [12, -5],
    [9, -1],
    [9, 4],
    [5, 6],
    [-2, 5],
    [-8, 4],
    [-13, 8],
    [-17, 14],
  ],
  [
    [44, -25],
    [47, -25],
    [50, -15],
    [49, -12],
    [44, -16],
  ], // Madagascar
  [
    [114, -22],
    [114, -34],
    [118, -35],
    [124, -33],
    [131, -31],
    [137, -33],
    [140, -38],
    [146, -39],
    [150, -37],
    [153, -32],
    [153, -25],
    [146, -19],
    [142, -11],
    [141, -17],
    [136, -12],
    [131, -11],
    [129, -15],
    [122, -17],
  ], // Australia
  [
    [-5, 50],
    [1, 51],
    [2, 53],
    [-2, 56],
    [-2, 58],
    [-5, 58],
    [-6, 56],
    [-3, 54],
    [-5, 52],
  ], // Britain
  [
    [130, 31],
    [132, 34],
    [136, 34],
    [140, 35],
    [141, 38],
    [142, 43],
    [145, 44],
    [141, 45],
    [140, 41],
    [139, 38],
    [136, 37],
    [132, 35],
  ], // Japan
  [
    [95, 5],
    [98, 4],
    [104, -2],
    [106, -6],
    [102, -4],
    [96, 2],
  ], // Sumatra
  [
    [109, 1],
    [111, -3],
    [116, -4],
    [119, 1],
    [117, 7],
    [113, 3],
  ], // Borneo
  [
    [105, -6],
    [114, -7],
    [114, -8],
    [106, -7],
  ], // Java
  [
    [131, -1],
    [138, -2],
    [147, -6],
    [150, -10],
    [141, -9],
    [135, -4],
  ], // New Guinea
  [
    [120, 18],
    [122, 18],
    [124, 12],
    [126, 7],
    [122, 7],
    [120, 14],
  ], // Philippines
  [
    [172, -34],
    [178, -38],
    [175, -41],
    [171, -46],
    [167, -46],
    [172, -41],
  ], // New Zealand
]

function inPoly(lon: number, lat: number, poly: [number, number][]) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

const RAD = Math.PI / 180
let DOTS: [number, number][] | null = null
/** Evenly spread points (Fibonacci sphere), kept where they land on a continent. */
function landDots() {
  if (DOTS) return DOTS
  const n = 14000
  const out: [number, number][] = []
  for (let i = 0; i < n; i++) {
    const lat = Math.asin(1 - (2 * (i + 0.5)) / n) / RAD
    const lon = ((((i * 137.50776) % 360) + 540) % 360) - 180
    if (LAND.some((p) => inPoly(lon, lat, p))) out.push([lon, lat])
  }
  return (DOTS = out)
}

export interface GlobeMarker {
  lon: number
  lat: number
  live?: boolean
  label?: string
}

/** `arcsTo`: draw illustrative request arcs from random points on the globe to this marker. */
export function DotGlobe({ markers, focusLon = 78, arcsTo }: { markers: GlobeMarker[]; focusLon?: number; arcsTo?: GlobeMarker }) {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    let ctx: CanvasRenderingContext2D | null = null
    try {
      ctx = canvas?.getContext('2d') ?? null
    } catch {
      ctx = null // jsdom has no canvas
    }
    if (!canvas || !ctx) return
    const g = ctx
    const dots = landDots()
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    let rot = -focusLon * RAD
    const tilt = -18 * RAD
    let raf = 0
    let visible = true
    let drag: { x: number; rot: number } | null = null
    let t = 0
    const arcs: { lon: number; lat: number; t0: number }[] = []
    const sources = arcsTo ? dots.filter(([lon]) => Math.abs(lon - arcsTo.lon) > 30) : []

    const size = () => {
      const r = canvas.getBoundingClientRect()
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = r.width * dpr
      canvas.height = r.height * dpr
      g.setTransform(dpr, 0, 0, dpr, 0, 0)
    }

    const project = (lon: number, lat: number, R: number, cx: number, cy: number) => {
      const l = lon * RAD + rot
      const p = lat * RAD
      const x = Math.cos(p) * Math.sin(l)
      const y = Math.sin(p)
      const z = Math.cos(p) * Math.cos(l)
      // tilt around the x axis so the north pole leans away
      const y2 = y * Math.cos(tilt) - z * Math.sin(tilt)
      const z2 = y * Math.sin(tilt) + z * Math.cos(tilt)
      return { x: cx + x * R, y: cy - y2 * R, z: z2 }
    }

    const draw = () => {
      const w = canvas.clientWidth
      const h = canvas.clientHeight
      const R = Math.min(w, h) * 0.46
      const cx = w / 2
      const cy = h / 2
      g.clearRect(0, 0, w, h)

      const halo = g.createRadialGradient(cx, cy, R * 0.75, cx, cy, R * 1.08)
      halo.addColorStop(0, 'rgba(80, 227, 150, 0.10)')
      halo.addColorStop(1, 'rgba(80, 227, 150, 0)')
      g.fillStyle = halo
      g.beginPath()
      g.arc(cx, cy, R * 1.08, 0, Math.PI * 2)
      g.fill()

      for (const [lon, lat] of dots) {
        const p = project(lon, lat, R, cx, cy)
        if (p.z < -0.05) continue
        const a = 0.18 + 0.75 * Math.max(0, p.z)
        g.fillStyle = `rgba(110, 224, 161, ${a})`
        g.fillRect(p.x - 0.9, p.y - 0.9, 1.8, 1.8)
      }

      if (arcsTo && sources.length) {
        if (t % 45 === 0 && arcs.length < 6) {
          const [lon, lat] = sources[Math.floor(Math.random() * sources.length)]
          if (project(lon, lat, R, cx, cy).z > 0.25) arcs.push({ lon, lat, t0: t })
        }
        const e = project(arcsTo.lon, arcsTo.lat, R, cx, cy)
        for (let i = arcs.length - 1; i >= 0; i--) {
          const a = arcs[i]
          const age = (t - a.t0) / 100
          if (age > 1.4) {
            arcs.splice(i, 1)
            continue
          }
          const s = project(a.lon, a.lat, R, cx, cy)
          if (s.z < 0 || e.z < 0) continue
          // quadratic curve lifted away from the globe's centre
          const mx = (s.x + e.x) / 2
          const my = (s.y + e.y) / 2
          const len = Math.hypot(mx - cx, my - cy) || 1
          const lift = Math.hypot(e.x - s.x, e.y - s.y) * 0.4
          const qx = mx + ((mx - cx) / len) * lift
          const qy = my + ((my - cy) / len) * lift
          const at = (u: number) => [(1 - u) * (1 - u) * s.x + 2 * (1 - u) * u * qx + u * u * e.x, (1 - u) * (1 - u) * s.y + 2 * (1 - u) * u * qy + u * u * e.y]
          const head = Math.min(1, age)
          const tail = Math.max(0, age - 0.45)
          const fade = age > 1 ? 1 - (age - 1) / 0.4 : 1
          g.lineWidth = 1.4
          g.strokeStyle = `rgba(140, 234, 182, ${0.75 * fade})`
          g.beginPath()
          for (let k = 0; k <= 24; k++) {
            const [x, y] = at(tail + ((head - tail) * k) / 24)
            if (k) g.lineTo(x, y)
            else g.moveTo(x, y)
          }
          g.stroke()
          g.fillStyle = `rgba(110, 224, 161, ${0.9 * fade})`
          g.beginPath()
          g.arc(s.x, s.y, 2, 0, Math.PI * 2)
          g.fill()
          if (age < 1) {
            const [hx, hy] = at(head)
            g.fillStyle = '#d9ffe9'
            g.shadowColor = 'rgba(110, 224, 161, 0.9)'
            g.shadowBlur = 10
            g.beginPath()
            g.arc(hx, hy, 2.4, 0, Math.PI * 2)
            g.fill()
            g.shadowBlur = 0
          }
        }
      }

      for (const m of markers) {
        const p = project(m.lon, m.lat, R, cx, cy)
        if (p.z < 0) continue
        const pulse = (t % 120) / 120
        g.strokeStyle = m.live ? `rgba(140, 234, 182, ${1 - pulse})` : `rgba(245, 158, 11, ${0.7 - pulse * 0.7})`
        g.lineWidth = 1.5
        g.beginPath()
        g.arc(p.x, p.y, 4 + pulse * 18, 0, Math.PI * 2)
        g.stroke()
        g.fillStyle = m.live ? '#8ceab6' : '#f59e0b'
        g.shadowColor = m.live ? 'rgba(110, 224, 161, 0.9)' : 'rgba(245, 158, 11, 0.8)'
        g.shadowBlur = 14
        g.beginPath()
        g.arc(p.x, p.y, 4.5, 0, Math.PI * 2)
        g.fill()
        g.shadowBlur = 0
        if (m.label) {
          g.font = '500 11px "JetBrains Mono", ui-monospace, monospace'
          const tw = g.measureText(m.label).width
          const bx = p.x + 12
          const by = p.y - 26
          g.fillStyle = 'rgba(6, 12, 9, 0.88)'
          g.strokeStyle = m.live ? 'rgba(80, 227, 150, 0.45)' : 'rgba(245, 158, 11, 0.45)'
          g.lineWidth = 1
          g.beginPath()
          g.roundRect(bx, by, tw + 18, 22, 6)
          g.fill()
          g.stroke()
          g.fillStyle = m.live ? '#8ceab6' : '#f59e0b'
          g.fillText(m.label, bx + 9, by + 15)
        }
      }
    }

    const resize = () => {
      size()
      draw() // resizing clears the canvas, so repaint even while paused
    }
    resize()

    const loop = () => {
      raf = requestAnimationFrame(loop)
      if (!visible) return
      if (!drag) rot += 0.0016
      t++
      draw()
    }
    if (!still) raf = requestAnimationFrame(loop)

    const down = (e: PointerEvent) => {
      drag = { x: e.clientX, rot }
      canvas.setPointerCapture(e.pointerId)
    }
    const move = (e: PointerEvent) => {
      if (!drag) return
      rot = drag.rot + (e.clientX - drag.x) * 0.006
      if (still) draw()
    }
    const up = () => {
      drag = null
    }
    canvas.addEventListener('pointerdown', down)
    canvas.addEventListener('pointermove', move)
    canvas.addEventListener('pointerup', up)
    canvas.addEventListener('pointercancel', up)
    window.addEventListener('resize', resize)
    const io = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(([e]) => (visible = e.isIntersecting)) : null
    io?.observe(canvas)

    return () => {
      cancelAnimationFrame(raf)
      io?.disconnect()
      window.removeEventListener('resize', resize)
      canvas.removeEventListener('pointerdown', down)
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('pointerup', up)
      canvas.removeEventListener('pointercancel', up)
    }
  }, [markers, focusLon, arcsTo])

  return <canvas ref={ref} className="pf-globe__canvas" aria-label="Globe showing where Inferxe GPU capacity runs. Drag to rotate." role="img" />
}
