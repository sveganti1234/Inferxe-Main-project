/**
 * Illustrations for the Solutions audience chapters. Purely decorative (aria-hidden), no measured values:
 * labels describe concepts only, and planned capabilities are tagged as planned.
 * Animations live in AudienceChapters.css and only run while a chapter is active.
 */

const MINT = '#8ceab6'
const EMERALD = '#50e396'
const LINE = 'rgba(140, 234, 182, 0.16)'

function Defs({ id }: { id: string }) {
  return (
    <defs>
      <linearGradient id={`${id}-panel`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor="rgba(18, 44, 31, 0.95)" />
        <stop offset="100%" stopColor="rgba(7, 18, 12, 0.95)" />
      </linearGradient>
    </defs>
  )
}

/** Developers: workload config → GPU recommendation → endpoint (planned). */
export function DevelopersVisual() {
  const code: [number, string][] = [
    [0, 'workload.yaml'],
    [16, 'model: <open model>'],
    [16, 'constraints:'],
    [32, 'latency: <target>'],
    [32, 'budget: <target>'],
    [16, 'region: <preferred>'],
  ]
  return (
    <svg viewBox="24 40 512 322" className="viz viz--dev" aria-hidden="true" focusable="false">
      <Defs id="dev" />
      {/* editor window */}
      <g className="viz__float">
        <rect x="36" y="56" width="260" height="236" rx="14" fill="url(#dev-panel)" stroke={LINE} />
        <circle cx="56" cy="76" r="4" fill="rgba(140,234,182,0.35)" />
        <circle cx="70" cy="76" r="4" fill="rgba(140,234,182,0.2)" />
        <circle cx="84" cy="76" r="4" fill="rgba(140,234,182,0.12)" />
        <line x1="36" y1="94" x2="296" y2="94" stroke={LINE} />
        {code.map(([indent, text], i) => (
          <g key={i} className="viz__code" style={{ ['--i' as string]: i }}>
            <text x={60 + indent} y={124 + i * 26} className="viz__mono" fill={i === 0 ? MINT : 'rgba(214, 240, 226, 0.72)'}>
              {text}
            </text>
          </g>
        ))}
        <rect className="viz__caret" x="60" y="268" width="7" height="14" rx="1" fill={EMERALD} />
      </g>
      {/* flow */}
      <path className="viz__flow" d="M296 174 C 340 174, 340 120, 384 120" fill="none" stroke={EMERALD} strokeWidth="1.5" />
      <path className="viz__flow" d="M296 174 C 340 174, 340 260, 384 260" fill="none" stroke={EMERALD} strokeWidth="1.5" />
      {/* GPU recommendation */}
      <g className="viz__node" style={{ ['--i' as string]: 1 }}>
        <rect x="384" y="78" width="140" height="84" rx="12" fill="url(#dev-panel)" stroke="rgba(80,227,150,0.45)" />
        <text x="400" y="104" className="viz__label">GPU MATCH</text>
        {[0, 1, 2, 3].map((k) => (
          <rect key={k} x={400 + k * 28} y="118" width="20" height="28" rx="3" fill={k === 1 ? EMERALD : 'rgba(140,234,182,0.14)'} />
        ))}
      </g>
      {/* endpoint (planned) */}
      <g className="viz__node" style={{ ['--i' as string]: 2 }}>
        <rect x="384" y="220" width="140" height="84" rx="12" fill="url(#dev-panel)" stroke={LINE} />
        <text x="400" y="246" className="viz__label">ENDPOINT</text>
        <circle className="viz__pulse" cx="406" cy="272" r="5" fill={EMERALD} />
        <text x="420" y="276" className="viz__mono viz__mono--sm" fill="rgba(214,240,226,0.72)">
          /v1/…
        </text>
        <text x="400" y="296" className="viz__tag">planned</text>
      </g>
      <text x="36" y="344" className="viz__caption">describe the workload → get a costed, compatible recommendation</text>
    </svg>
  )
}

/** Enterprises: layered control plane over regional compute inside a governance boundary. */
export function EnterprisesVisual() {
  const layers = ['POLICY', 'PLACEMENT', 'COMPUTE']
  const regions = [
    { x: 120, y: 330, label: 'region a' },
    { x: 280, y: 352, label: 'region b' },
    { x: 440, y: 330, label: 'region c' },
  ]
  return (
    <svg viewBox="28 24 504 380" className="viz viz--ent" aria-hidden="true" focusable="false">
      <Defs id="ent" />
      <rect className="viz__boundary" x="40" y="34" width="480" height="356" rx="22" fill="none" stroke="rgba(140,234,182,0.4)" strokeDasharray="6 8" />
      <text x="60" y="58" className="viz__label">GOVERNANCE BOUNDARY</text>
      {layers.map((name, i) => (
        <g key={name} className="viz__layer" style={{ ['--i' as string]: i }}>
          <path
            d={`M280 ${92 + i * 58} L410 ${132 + i * 58} L280 ${172 + i * 58} L150 ${132 + i * 58} Z`}
            fill={i === 0 ? 'rgba(80,227,150,0.16)' : 'rgba(18,44,31,0.85)'}
            stroke={i === 0 ? 'rgba(80,227,150,0.6)' : LINE}
          />
          <text x="422" y={136 + i * 58} className="viz__label">
            {name}
          </text>
        </g>
      ))}
      {regions.map((r, i) => (
        <g key={r.label} className="viz__node" style={{ ['--i' as string]: i + 3 }}>
          <line className="viz__flow" x1="280" y1="288" x2={r.x} y2={r.y - 10} stroke={EMERALD} strokeWidth="1.2" />
          <circle cx={r.x} cy={r.y} r="9" fill="rgba(7,18,12,1)" stroke={EMERALD} />
          <circle className="viz__pulse" cx={r.x} cy={r.y} r="3.5" fill={MINT} style={{ ['--i' as string]: i }} />
          <text x={r.x} y={r.y + 26} textAnchor="middle" className="viz__mono viz__mono--sm" fill="rgba(214,240,226,0.6)">
            {r.label}
          </text>
        </g>
      ))}
      <g className="viz__node" style={{ ['--i' as string]: 6 }}>
        <rect x="296" y="46" width="106" height="26" rx="13" fill="rgba(80,227,150,0.1)" stroke="rgba(80,227,150,0.3)" />
        <text x="349" y="63" textAnchor="middle" className="viz__mono viz__mono--sm" fill={MINT}>
          audit events
        </text>
        <rect x="408" y="46" width="98" height="26" rx="13" fill="rgba(80,227,150,0.06)" stroke={LINE} />
        <text x="457" y="63" textAnchor="middle" className="viz__mono viz__mono--sm" fill="rgba(214,240,226,0.7)">
          quotas
        </text>
      </g>
    </svg>
  )
}

/** Applications: REQUEST → DEPLOYMENT → RESPONSE with lifecycle verbs. */
export function ApplicationsVisual() {
  const nodes = [
    { x: 40, label: 'REQUEST', sub: 'your product' },
    { x: 210, label: 'DEPLOYMENT', sub: 'GPU-backed' },
    { x: 380, label: 'RESPONSE', sub: 'usage + cost' },
  ]
  return (
    <svg viewBox="28 44 504 344" className="viz viz--app" aria-hidden="true" focusable="false">
      <Defs id="app" />
      {/* faint grid */}
      {Array.from({ length: 9 }, (_, i) => (
        <line key={`v${i}`} x1={i * 70} y1="0" x2={i * 70} y2="420" stroke="rgba(140,234,182,0.05)" />
      ))}
      <path className="viz__flow viz__flow--fast" d="M180 170 L210 170" stroke={EMERALD} strokeWidth="2" fill="none" />
      <path className="viz__flow viz__flow--fast" d="M350 170 L380 170" stroke={EMERALD} strokeWidth="2" fill="none" />
      <path className="viz__flow" d="M450 210 C 450 330, 110 330, 110 210" stroke="rgba(140,234,182,0.45)" strokeWidth="1.2" fill="none" />
      {nodes.map((n, i) => (
        <g key={n.label} className="viz__node" style={{ ['--i' as string]: i }}>
          <rect x={n.x} y="130" width="140" height="80" rx="14" fill="url(#app-panel)" stroke={i === 1 ? 'rgba(80,227,150,0.55)' : LINE} />
          <text x={n.x + 16} y="162" className="viz__label">
            {n.label}
          </text>
          <text x={n.x + 16} y="186" className="viz__mono viz__mono--sm" fill="rgba(214,240,226,0.62)">
            {n.sub}
          </text>
          {i === 1 && <circle className="viz__pulse" cx={n.x + 122} cy="152" r="4.5" fill={EMERALD} />}
        </g>
      ))}
      <g className="viz__node" style={{ ['--i' as string]: 3 }}>
        {['create', 'inspect', 'stop'].map((verb, i) => (
          <g key={verb}>
            <rect x={150 + i * 90} y="62" width="74" height="26" rx="13" fill="rgba(80,227,150,0.07)" stroke={LINE} />
            <text x={187 + i * 90} y="79" textAnchor="middle" className="viz__mono viz__mono--sm" fill={MINT}>
              {verb}
            </text>
          </g>
        ))}
        <text x="430" y="79" className="viz__tag">planned</text>
      </g>
      <text x="40" y="372" className="viz__caption">OpenAPI-first contract · read usage and cost back</text>
    </svg>
  )
}

/** Researchers: abstract comparison curves across GPU classes. No values. */
export function ResearchersVisual() {
  const classes = ['L4', 'L40S', 'H100', 'H200']
  return (
    <svg viewBox="44 22 482 376" className="viz viz--res" aria-hidden="true" focusable="false">
      <Defs id="res" />
      <rect x="60" y="50" width="450" height="270" rx="14" fill="url(#res-panel)" stroke={LINE} />
      {[0, 1, 2, 3, 4].map((i) => (
        <line key={`h${i}`} x1="90" y1={80 + i * 52} x2="490" y2={80 + i * 52} stroke="rgba(140,234,182,0.08)" />
      ))}
      {classes.map((c, i) => (
        <g key={c}>
          <line x1={120 + i * 114} y1="76" x2={120 + i * 114} y2="290" stroke="rgba(140,234,182,0.06)" />
          <text x={120 + i * 114} y="344" textAnchor="middle" className="viz__mono" fill="rgba(214,240,226,0.72)">
            {c}
          </text>
        </g>
      ))}
      <path className="viz__curve" style={{ ['--i' as string]: 0 }} d="M120 262 C 200 240, 250 190, 348 150 S 440 96, 462 92" fill="none" stroke={EMERALD} strokeWidth="2.2" pathLength={1} />
      <path className="viz__curve" style={{ ['--i' as string]: 1 }} d="M120 230 C 210 222, 270 206, 348 196 S 440 172, 462 166" fill="none" stroke={MINT} strokeWidth="1.6" pathLength={1} opacity="0.7" />
      <path className="viz__curve" style={{ ['--i' as string]: 2 }} d="M120 120 C 210 150, 270 196, 348 228 S 440 252, 462 258" fill="none" stroke="rgba(140,234,182,0.45)" strokeWidth="1.4" pathLength={1} />
      <g className="viz__node" style={{ ['--i' as string]: 3 }}>
        {[
          ['tokens/sec', EMERALD],
          ['latency', MINT],
          ['TTFT', 'rgba(140,234,182,0.45)'],
        ].map(([label, color], i) => (
          <g key={label}>
            <line x1={90 + i * 120} y1="380" x2={110 + i * 120} y2="380" stroke={color} strokeWidth="2" />
            <text x={118 + i * 120} y="384" className="viz__mono viz__mono--sm" fill="rgba(214,240,226,0.7)">
              {label}
            </text>
          </g>
        ))}
      </g>
      <text x="90" y="40" className="viz__label">GPU CLASS COMPARISON · ILLUSTRATIVE</text>
    </svg>
  )
}

export const CHAPTER_VISUALS = [DevelopersVisual, EnterprisesVisual, ApplicationsVisual, ResearchersVisual]
