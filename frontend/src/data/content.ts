import {
  Shuffle,
  Scale,
  Gauge,
  Network,
  ServerCog,
  ShieldCheck,
  Database,
  Activity,
  KeyRound,
  Globe2,
  Timer,
  Wallet,
  GitBranch,
  Radar,
  Terminal,
  FlaskConical,
  Building2,
  Code2,
  LineChart,
  Container,
  Fingerprint,
  EyeOff,
  FileSearch,
  RefreshCw,
  HeartPulse,
  Microscope,
  Sparkles,
  Plug,
  ListChecks,
  Zap,
  Coins,
  Layers,
  Cpu,
  Lock,
  Rocket,
  Brain,
  Receipt,
  Bot,
  ScanSearch,
  Route,
  Send,
  UserRound,
  Users,
  FolderLock,
  LockKeyhole,
  Compass,
  Search,
  RotateCcw,
  type LucideIcon,
} from 'lucide-react'

/* ── Problem (deck slide 2) ───────────────────────────── */
export const PROBLEMS: { icon: LucideIcon; title: string; body: string }[] = [
  {
    icon: Shuffle,
    title: 'Too many choices',
    body: 'Teams match workloads to GPU models, VRAM and provider SKUs, or pick from dozens of hosted LLMs, on their own.',
  },
  {
    icon: Scale,
    title: 'Hard-to-compare pricing',
    body: 'GPU-hour, reserved and per-token LLM pricing differ by provider and region.',
  },
  {
    icon: Plug,
    title: 'Provider-specific APIs',
    body: 'Every GPU cloud and LLM provider has its own API, keys, deployment steps and billing.',
  },
  {
    icon: Radar,
    title: 'Uncertain availability',
    body: 'Capacity shifts, and there is little comparable performance data per workload.',
  },
]

/* ── Intents (deck slide 3) ───────────────────────────── */
export const INTENTS = [
  {
    id: 'cost',
    label: 'Cost',
    icon: Coins,
    quote: 'Give me the cheapest GPU that can run this workload.',
    detail:
      'Hard constraints first — model, VRAM, context — then rank every compatible option by effective price and pick the cheapest that fits.',
    outcome: 'Lowest compatible ₹/hr',
  },
  {
    id: 'speed',
    label: 'Speed',
    icon: Zap,
    quote: 'Give me the fastest available GPU within my budget.',
    detail:
      'Compatible GPUs are scored on throughput and latency, then filtered by the budget you set. You get the quickest option you can afford.',
    outcome: 'Highest throughput under cap',
  },
  {
    id: 'policy',
    label: 'Policy',
    icon: Globe2,
    quote: 'Run this model in India, on sovereign capacity only.',
    detail:
      'Region, provider and sovereign-capacity rules become hard constraints. The engine only considers placements that satisfy your policy.',
    outcome: 'Placement that satisfies policy',
  },
] as const

/* ── How it works (deck slide 4) ──────────────────────── */
export const STEPS: { n: string; icon: LucideIcon; title: string; body: string }[] = [
  { n: '01', icon: ListChecks, title: 'Describe workload', body: 'Model, memory, latency, budget, region and policy.' },
  { n: '02', icon: ScanSearch, title: 'Filter by compatibility', body: 'Remove GPUs and providers that fail hard constraints.' },
  { n: '03', icon: Gauge, title: 'Score and select', body: 'Rank on price, latency, throughput and availability.' },
  { n: '04', icon: ServerCog, title: 'Provision through adapter', body: 'Provider-specific calls stay behind one contract.' },
  { n: '05', icon: RefreshCw, title: 'Run, observe, learn', body: 'Telemetry and cost feed back into future routing.' },
]

/* ── Architecture (deck slide 5) ──────────────────────── */
export const LAYERS: {
  id: string
  tag: string
  title: string
  body: string
  chips: string[]
  icon: LucideIcon
}[] = [
  {
    id: 'experience',
    tag: 'LAYER 01',
    title: 'Experience + API',
    body: 'Web console and an OpenAPI-first developer API, with API keys and quotas.',
    chips: ['Web console', 'OpenAPI-first API', 'LLM Playground', 'API keys', 'Quotas'],
    icon: Terminal,
  },
  {
    id: 'control',
    tag: 'LAYER 02',
    title: 'Control plane',
    body: 'Workload profile, compatibility, routing, policy and telemetry.',
    chips: ['Workload profile', 'Compatibility', 'Routing', 'Policy', 'Telemetry'],
    icon: Brain,
  },
  {
    id: 'abstraction',
    tag: 'LAYER 03',
    title: 'Provider abstraction',
    body: 'One adapter contract: catalogue, capacity, lifecycle and errors.',
    chips: ['Catalogue', 'Capacity', 'Lifecycle', 'Errors'],
    icon: Plug,
  },
  {
    id: 'providers',
    tag: 'LAYER 04',
    title: 'GPU and LLM providers',
    body: 'Adding a GPU cloud or an LLM provider means adding an adapter. The public API stays the same.',
    chips: ['Hosted LLMs · live', 'Groq · OpenRouter · Gemini · Cerebras', 'JarvisLabs · MVP target', 'Mock adapter', 'More providers · Phase 2'],
    icon: Cpu,
  },
]

/* ── Moat (deck slide 7) ──────────────────────────────── */
export const MOAT: { icon: LucideIcon; title: string; body: string }[] = [
  { icon: Database, title: 'Normalized provider & GPU data', body: 'One comparable schema across providers, regions and billing models.' },
  { icon: FlaskConical, title: 'Measured benchmark corpus', body: 'TTFT, latency and tokens/sec measured per workload — not assumed.' },
  { icon: Route, title: 'Routing & policy engine', body: 'Deterministic compatibility plus scored, policy-aware placement.' },
  { icon: Code2, title: 'Developer API adoption', body: 'A stable, OpenAPI-first contract applications build against once.' },
  { icon: Plug, title: 'Provider adapter ecosystem', body: 'Every new adapter widens supply without touching the public API.' },
  { icon: HeartPulse, title: 'Telemetry & reliability history', body: 'Operational data compounds into better placement and failover.' },
  { icon: ShieldCheck, title: 'Enterprise governance layer', body: 'Audit events, quotas, rate limits and private control-plane options.' },
]

export const MARKET = {
  supply: {
    title: 'GPU providers',
    caption: 'Rent capacity',
    names: ['JarvisLabs (MVP)', 'E2E Networks', 'Yotta', 'Cyfuture', 'Tata Communications', 'Sify'],
    note: 'India-focused providers under evaluation as future adapters, subject to commercial and API availability.',
  },
  intermediaries: {
    title: 'Marketplaces & intermediaries',
    caption: 'Aggregate supply',
    names: ['Shadeform', 'Spheron AI', 'GPUNET', 'SphereCompute', 'Vast.ai', 'TensorDock'],
    note: 'Provider aggregation and supplier matchmaking already exist.',
  },
}

/* ── Business model (deck slide 8, DPR §14) ───────────── */
export const STREAMS: {
  icon: LucideIcon
  title: string
  body: string
  phase: string
  tone: 'lime' | 'cyan' | 'amber' | 'violet'
}[] = [
  { icon: Coins, title: 'Usage margin', body: 'A fee over normalized provider compute cost.', phase: 'Early commercial phase', tone: 'lime' },
  { icon: Container, title: 'Managed inference fee', body: 'An added fee when Inferxe manages the runtime.', phase: 'After runtime is stable', tone: 'cyan' },
  { icon: Building2, title: 'Enterprise subscription', body: 'Private control plane, governance and SLA.', phase: 'Enterprise phase', tone: 'violet' },
  { icon: Wallet, title: 'Reserved capacity margin', body: 'Margin on committed capacity.', phase: 'Later phase', tone: 'amber' },
  { icon: Network, title: 'Provider revenue share', body: 'Commercial terms for routed demand.', phase: 'After multi-provider launch', tone: 'lime' },
]

export const PRICING_MODELS = [
  { title: 'GPU-based', basis: 'GPU capacity allocated or consumed', unit: 'GPU-hour / GPU-minute' },
  { title: 'Request-based', basis: 'Number of inference requests', unit: 'Per request' },
  { title: 'Reserved / committed', basis: 'Reserved capacity for a defined period', unit: 'Hour / day / week / month' },
]

export const PRICING_FAQ = [
  {
    q: 'What do I actually pay?',
    a: 'Customer price = provider cost + service fee. The fee is applied over the normalized provider compute cost, so you always see what the GPU costs and what Inferxe adds.',
  },
  {
    q: 'Are the rates on this page final?',
    a: 'No. They are planning figures — indicative ranges and suggested list rates. Provider pricing, taxes, region, discounts and availability are verified against live provider rate cards before any commercial commitment.',
  },
  {
    q: 'Does Inferxe own the GPUs?',
    a: 'No. Inferxe is the decision and orchestration layer. In the MVP, JarvisLabs supplies the underlying GPU infrastructure; we do not own physical GPUs.',
  },
  {
    q: 'How is billing handled during the MVP?',
    a: 'The MVP shows estimated infrastructure cost for every deployment — estimated up front, recorded from usage afterwards. Unified multi-provider billing is part of the later roadmap.',
  },
  {
    q: 'What happens if a provider fails?',
    a: 'The platform records the error, marks the resource unhealthy, returns a controlled error and keeps deployment state clean so nothing is orphaned. Automatic multi-provider failover arrives with Phase 3.',
  },
  {
    q: 'Which models can I run?',
    a: 'Open-weight models such as Qwen, Llama and Mistral, subject to hardware compatibility. The engine checks weights, KV-cache and runtime overhead against VRAM before it recommends a GPU.',
  },
]

/* ── Roadmap (deck slide 9, DPR §12–§13) ──────────────── */
export const MVP_TRACKS: { id: string; title: string; weeks: [number, number]; items: string; color: string }[] = [
  { id: 'foundation', title: 'Foundation', weeks: [1, 4], items: 'Control plane, auth, API keys, GPU catalogue', color: 'var(--brand)' },
  { id: 'engine', title: 'Core engine', weeks: [3, 7], items: 'Compatibility, routing, JarvisLabs adapter, vLLM', color: 'var(--cyan)' },
  { id: 'console', title: 'Console + ops', weeks: [5, 9], items: 'Cost views, monitoring, audit events, rate limits', color: 'var(--amber)' },
  { id: 'validation', title: 'Validation', weeks: [8, 12], items: 'End-to-end tests, mock adapter, benchmarks, handover', color: 'var(--violet)' },
]

export const PHASES: { phase: string; title: string; body: string; icon: LucideIcon }[] = [
  { phase: 'Phase 2', title: 'More providers', body: 'Additional provider adapters and live price normalization.', icon: Plug },
  { phase: 'Phase 3', title: 'Telemetry-driven routing', body: 'Routing learns from observed latency, errors and cost — with automatic failover.', icon: Activity },
  { phase: 'Phases 4–6', title: 'Multi-region & enterprise', body: 'Multi-region placement and an enterprise control plane.', icon: Globe2 },
]

export const DELIVERY_PHASES = [
  { n: 1, title: 'Requirements & architecture', weeks: [1, 2], out: 'Requirements freeze, architecture, database model, API contract, technology setup.' },
  { n: 2, title: 'UI/UX & frontend foundation', weeks: [2, 3], out: 'Dashboard, requirement form, GPU recommendation screens and authentication flow.' },
  { n: 3, title: 'Backend foundation', weeks: [2, 4], out: 'FastAPI services, PostgreSQL schema, auth integration, API security and validation.' },
  { n: 4, title: 'JarvisLabs integration', weeks: [3, 5], out: 'Provider adapter, resource lookup, provisioning, lifecycle and error handling.' },
  { n: 5, title: 'vLLM / model deployment', weeks: [4, 6], out: 'Docker serving environment, model loading, inference endpoint and deployment automation.' },
  { n: 6, title: 'Usage, cost & monitoring', weeks: [5, 7], out: 'Usage records, pricing estimates, Prometheus/Grafana metrics and status dashboard.' },
  { n: 7, title: 'Integration testing', weeks: [7, 9], out: 'End-to-end provisioning, inference, failure and performance tests.' },
  { n: 8, title: 'Optimization & documentation', weeks: [9, 10], out: 'Bug fixes, benchmark tuning, API docs, deployment guide and user guide.' },
  { n: 9, title: 'Staging, demo & go-live', weeks: [10, 12], out: 'Staging validation, final demonstration, handover and production readiness review.' },
] as { n: number; title: string; weeks: [number, number]; out: string }[]

export const FUTURE_SCOPE: { n: string; icon: LucideIcon; title: string; body: string }[] = [
  { n: '01', icon: Network, title: 'Multi-LLM & multi-provider integration', body: 'Add multiple LLMs and third-party inference/GPU providers through a common adapter layer.' },
  { n: '02', icon: Route, title: 'AI-based intelligent routing', body: 'Select the inference source on cost, latency, model capability and observed availability.' },
  { n: '03', icon: Rocket, title: 'Advanced vLLM serving', body: 'Improve throughput, batching and concurrent-request handling.' },
  { n: '04', icon: ScanSearch, title: 'Intelligent request classification', body: 'Classify request complexity and choose the suitable execution path.' },
  { n: '05', icon: Coins, title: 'Dynamic cost optimization', body: 'Compare current pricing and usage patterns to pick cost-efficient execution.' },
  { n: '06', icon: LineChart, title: 'Real-time monitoring & latency optimization', body: 'Use observed response time, errors and provider health to improve selection.' },
  { n: '07', icon: RefreshCw, title: 'Automatic failover & recovery', body: 'Move eligible workloads to another provider when the primary is unavailable.' },
  { n: '08', icon: EyeOff, title: 'Privacy-aware routing', body: 'Use workload sensitivity and data-handling requirements to select controlled execution.' },
  { n: '09', icon: Building2, title: 'Enterprise & on-premise deployment', body: 'Private deployments, governance and enterprise infrastructure requirements.' },
  { n: '10', icon: Microscope, title: 'Continuous benchmarking & quality evaluation', body: 'Continuously compare latency, cost and response quality across supported sources.' },
]

export const BENCH_METRICS = [
  'Time-to-first-token (TTFT)',
  'End-to-end response latency',
  'Output tokens per second',
  'Model loading time',
  'GPU memory utilization',
  'VRAM consumption',
  'CPU / RAM utilization',
  'Concurrent-request behaviour',
  'Request success / error rate',
  'Streaming responsiveness',
]

/* ── End-to-end workflow (DPR §5.3) ───────────────────── */
export const E2E_STEPS = [
  'Customer registers or logs in',
  'Selects a supported model and enters workload requirements',
  'Backend validates requirements and checks compatible GPU options',
  'Recommendation logic selects a suitable GPU configuration',
  'Backend calls the provider through the adapter',
  'GPU instance is provisioned and its lifecycle state is stored',
  'Docker and vLLM are configured on the GPU resource',
  'The open LLM is loaded and exposed through an inference endpoint',
  'Customer sends prompts through the console or API',
  'Response, latency and usage are recorded',
  'Customer stops or terminates the deployment when finished',
]

export const ARCH_LAYERS = [
  { layer: 'Client', main: 'React + TypeScript', does: 'Requirements, GPU selection, deployment status, pricing and inference UI.' },
  { layer: 'Identity / API', main: 'Demo sessions, API keys, HTTPS', does: 'Local demo identity and secure programmatic access.' },
  { layer: 'Application', main: 'FastAPI + Python', does: 'Requirement analysis, GPU recommendation, provisioning orchestration, deployment state and inference coordination.' },
  { layer: 'Provider integration', main: 'Provider API / SDK adapter', does: 'Availability and resource lookup, instance creation and lifecycle operations.' },
  { layer: 'Execution', main: 'GPU + Docker + vLLM + Qwen / Llama / Mistral', does: 'Actual model serving and inference.' },
  { layer: 'Data / observability', main: 'PostgreSQL, Redis, Prometheus, Grafana', does: 'Users, resources, deployments, usage, pricing, logs/metrics and cached state.' },
]

export const FLOW_NODES = [
  'Customer',
  'Requirements',
  'GPU recommendation',
  'Inferxe / FastAPI',
  'Provider GPU',
  'Docker + vLLM',
  'Open LLM',
  'Inference API',
  'Usage · performance · cost',
]

export const LIFECYCLE = ['Requested', 'Validating', 'Provisioning', 'Deploying', 'Running', 'Stopping', 'Terminated']

/* ── Data model (DPR §8.1) ────────────────────────────── */
export const DATA_ENTITIES: { name: string; info: string }[] = [
  { name: 'Users', info: 'Account identity, authentication references, status and roles.' },
  { name: 'Providers', info: 'Provider identity, integration configuration and health/status metadata.' },
  { name: 'GPU configurations', info: 'GPU type, VRAM, capabilities, pricing references and compatibility metadata.' },
  { name: 'Models', info: 'Model family, variant, deployment requirements and supported GPUs.' },
  { name: 'Deployments', info: 'Customer, provider resource, model, state, timestamps, endpoint metadata and lifecycle events.' },
  { name: 'Inference requests', info: 'Deployment, request ID, status, latency/TTFT and timestamps.' },
  { name: 'Usage', info: 'Token and request counts, runtime and estimated cost.' },
  { name: 'Pricing', info: 'GPU/resource price, unit, source, timestamp and validity context.' },
  { name: 'Audit / events', info: 'Provisioning, lifecycle, security and operational events.' },
]

/* ── API ──────────────────────────────────────────────── */
// The public API reference is the Developers page (pages/Developers.tsx), which documents the real routes
// (POST /api/v1/inference, GET /api/v1/health). The full contract is the inference service's OpenAPI schema.
export const ERRORS: { code: string; meaning: string }[] = [
  { code: '400', meaning: 'Invalid requirement, model, GPU or request data.' },
  { code: '401 / 403', meaning: 'Authentication or authorization failure.' },
  { code: '404', meaning: 'Deployment, model or resource not found.' },
  { code: '409', meaning: 'Conflicting deployment or resource state.' },
  { code: '429', meaning: 'Rate limit or controlled admission response.' },
  { code: '500', meaning: 'Unexpected platform-side failure.' },
  { code: '502 / 503', meaning: 'Provider or inference service unavailable.' },
  { code: '504', meaning: 'Provider or inference service timeout.' },
]

export const RELIABILITY_PRACTICES = [
  { icon: Zap, title: 'Async provider I/O', body: 'Asynchronous calls to providers where appropriate.' },
  { icon: Timer, title: 'Timeouts & controlled retries', body: 'Bounded provider timeouts and retries for retryable failures only.' },
  { icon: Fingerprint, title: 'Idempotent provisioning', body: 'Idempotency for provisioning operations where supported.' },
  { icon: Database, title: 'Cached metadata', body: 'Stable GPU/model metadata cached; Redis optional in Phase 1.' },
  { icon: HeartPulse, title: 'Health checks', body: 'Probes for provider and vLLM services.' },
  { icon: GitBranch, title: 'Explicit state transitions', body: 'Deployment states prevent duplicate provisioning.' },
]

/* ── Tech stack (DPR §10) ─────────────────────────────── */
export const STACK: { cat: string; tech: string; role: string }[] = [
  { cat: 'Frontend', tech: 'React + TypeScript', role: 'Customer dashboard, requirement forms, GPU selection, deployment status and inference UI.' },
  { cat: 'Backend', tech: 'FastAPI + Python', role: 'API, orchestration, GPU recommendation, provider integration and inference coordination.' },
  { cat: 'Database', tech: 'PostgreSQL', role: 'Users, GPUs, models, deployments, pricing, usage and performance.' },
  { cat: 'GPU compute', tech: 'NVIDIA GPUs via JarvisLabs.ai', role: 'Actual GPU compute and provider resource lifecycle (single provider in the MVP).' },
  { cat: 'LLM serving', tech: 'vLLM', role: 'GPU-backed model serving and OpenAI-compatible inference endpoint.' },
  { cat: 'Models', tech: 'Qwen / Llama / Mistral', role: 'Open-weight model execution on provisioned GPUs.' },
  { cat: 'Authentication', tech: 'Local demo sessions', role: 'Browser-only demo registration and login; not intended for production identity or access control.' },
  { cat: 'API security', tech: 'API keys + HTTPS', role: 'Programmatic access and encryption in transit.' },
  { cat: 'Cache', tech: 'Redis (optional)', role: 'Availability, pricing and deployment-state cache.' },
  { cat: 'Observability', tech: 'Prometheus + Grafana', role: 'Health, latency, throughput and resource metrics.' },
  { cat: 'Containers', tech: 'Docker', role: 'Reproducible application and vLLM environments.' },
  { cat: 'Cloud', tech: 'AWS', role: 'Customer-facing platform services; the GPU provider stays the compute layer.' },
  { cat: 'Delivery', tech: 'GitLab', role: 'Repository, branches, code review and CI/CD.' },
]

/* ── Security, trust, risk (DPR §6.7, §11) ────────────── */
/* ── Security & trust page ──
   Every statement below was checked against the platform code (2 Dec 2026). `status` says where each stands:
   'live'    in place in the platform;
   'partial' in place for part of what the card describes (the card says which part);
   'rollout' built, and switched on by a pending database update (see docs/MIGRATION_EXECUTION_PLAN.md).
   Keep claims to what is verified: no certification, encryption-at-rest or retention guarantee is made. */
export type SecurityStatus = 'live' | 'partial' | 'rollout'
export const SECURITY_STATUS_LABEL: Record<SecurityStatus, string> = {
  live: 'In place',
  partial: 'Partial',
  rollout: 'Rolling out',
}

export const SECURITY_CONTROLS: { icon: LucideIcon; title: string; body: string; detail: string; status: SecurityStatus }[] = [
  { icon: KeyRound, title: 'Managed secrets', status: 'live', detail: 'Secrets set per environment, never committed',
    body: 'Service keys and database credentials live in the hosting platform’s secret settings, never in source code. The website build refuses to bundle server keys.' },
  { icon: Fingerprint, title: 'Managed identity', status: 'live', detail: 'Customer · admin · super admin',
    body: 'Customers sign in with AWS Cognito, and every request’s token is checked for signature, issuer, audience and expiry. Administrator sessions are checked against the database each time and can be revoked at once.' },
  { icon: Network, title: 'Isolated inference endpoints', status: 'live', detail: 'One public gateway; internal services stay private',
    body: 'Model and GPU-health services listen only inside the server. A single public gateway is the way in, and inference calls need an Inferxe API key.' },
  { icon: Gauge, title: 'Rate limits & quotas', status: 'live', detail: '20 sign-ins/min · 120 inference/min · 10 GB storage',
    body: 'Requests are limited per API key and per network address, so a burst or a forged token cannot exhaust the platform. Storage has a per-customer quota enforced on the server.' },
  { icon: ScanSearch, title: 'Input validation', status: 'live', detail: 'Schemas · file types · safe paths · size caps',
    body: 'Size, type and format are checked before a request reaches a model or the database. Uploaded knowledge documents are screened for prompt-injection text and refused if they contain it.' },
  { icon: FileSearch, title: 'Audit trail', status: 'partial', detail: 'Who · what · when · from which address',
    body: 'Administrator sign-ins, failed and blocked attempts, account changes, key revocations and blocked role violations are recorded. Broader operational logging is planned.' },
]

export const PRIVACY_CARDS: { icon: LucideIcon; title: string; body: string; status: SecurityStatus }[] = [
  { icon: UserRound, title: 'Your data stays yours', status: 'live',
    body: 'Every customer query is scoped to the identity in your verified sign-in, never to an ID sent by the browser. Database tables have row-level security, and browsers cannot query them directly.' },
  { icon: Users, title: 'Organization-level access', status: 'rollout',
    body: 'Knowledge documents are either public or limited to one organization, and the assistant only searches public documents and those of your verified organization. Organization document listings switch on with a pending database update.' },
  { icon: FolderLock, title: 'Secure files and storage', status: 'partial',
    body: 'Files sit under your own storage path, and download links expire within five minutes. Measuring large uploads in storage itself, instead of trusting the browser, switches on with a pending database update.' },
  { icon: LockKeyhole, title: 'Protected in transit', status: 'live',
    body: 'The website and API are served over HTTPS, and database connections require TLS. Browsers also get headers that block framing and content-type sniffing.' },
]

export const PRIVACY_PENDING = [
  'Retention and deletion rules for prompts and responses.',
  'Encryption at rest relies on our hosting providers’ defaults and has not been independently assessed.',
  'Region-aware data residency and a compliance assessment are on the roadmap. No certification is claimed.',
]

/** NIST Cybersecurity Framework 2.0 functions, used as a reference structure only (no certification). */
export const CSF_FUNCTIONS: { icon: LucideIcon; name: string; body: string; evidence: string; risks: string[] }[] = [
  { icon: Compass, name: 'Govern', risks: ['R-14', 'R-09'], body: 'Every identified risk has an owner, a likelihood, an impact and a mitigation.', evidence: '15 risks scored' },
  { icon: Search, name: 'Identify', risks: ['R-12', 'R-10'], body: 'Data flows, services and the database schema are documented and rebuilt from versioned migrations.', evidence: 'Schema reference' },
  { icon: ShieldCheck, name: 'Protect', risks: ['R-04', 'R-11'], body: 'Verified sign-in, role checks, row-level security, rate limits and input validation.', evidence: 'Six layers above' },
  { icon: Radar, name: 'Detect', risks: ['R-10', 'R-05'], body: 'Security events are recorded, and health checks watch the gateway, services and GPUs.', evidence: 'Audit + health checks' },
  { icon: Zap, name: 'Respond', risks: ['R-11', 'R-03'], body: 'Sessions and API keys can be revoked at once; suspended accounts lose access on their next request.', evidence: 'Instant revocation' },
  { icon: RotateCcw, name: 'Recover', risks: ['R-13', 'R-02'], body: 'Each database change ships with a rollback step and is rehearsed on a disposable copy first.', evidence: 'Recovery checklist' },
]

export const ACCESS_ROLES: { role: string; body: string }[] = [
  { role: 'Customer', body: 'Their own workspace, files, keys, wallet and deployments. Every query is filtered to their verified identity.' },
  { role: 'Admin', body: 'Operates the platform: customers, GPU health and notifications. Cannot manage other administrators.' },
  { role: 'Super admin', body: 'Manages administrator accounts, keys and audit logs. Roles come from the database, never from token claims.' },
]

export const ACCESS_CONTROLS: { title: string; body: string; status: SecurityStatus; tags?: string[] }[] = [
  { title: 'API-key scopes', status: 'rollout', tags: ['inference', 'volumes:read', 'volumes:write'],
    body: 'Keys are stored as SHA-256 hashes and shown once, when created. Per-key scopes switch on with a pending database update; until then every key is limited to inference.' },
  { title: 'Session security', status: 'live',
    body: 'Administrator sessions live in an HttpOnly, Secure, SameSite cookie that page scripts cannot read. Changes made with it need an extra header, and signing out revokes the session on the server.' },
  { title: 'Organization boundaries', status: 'rollout',
    body: 'Organization documents are visible only to that organization’s members, and the organization is resolved on the server, never taken from the request.' },
]

/** The stages an inference request passes through, in order. Each point is checked against backend/inference. */
export const REQUEST_FLOW: { icon: LucideIcon; title: string; summary: string; points: string[] }[] = [
  { icon: Fingerprint, title: 'Authentication', summary: 'Verify the caller and session.',
    points: ['Inferxe API key checked against its stored hash', 'Sign-in tokens checked for signature, issuer, audience and expiry', 'Suspended accounts refused'] },
  { icon: ScanSearch, title: 'Validation', summary: 'Check the request before anything runs.',
    points: ['Prompt must be non-empty text within size limits', 'Model and settings checked before any provider call', 'Uploaded documents screened for prompt-injection text'] },
  { icon: Route, title: 'Routing', summary: 'One controlled gateway.',
    points: ['A single public gateway; internal services stay private', 'Rate limits per key and per address', 'Limited concurrent slots; overflow is asked to retry'] },
  { icon: Cpu, title: 'Inference', summary: 'Run on the selected provider.',
    points: ['Called server to server, never from the browser', 'The provider key stays on the server', 'The provider receives the prompt and generation settings'] },
  { icon: Send, title: 'Response', summary: 'Return the result through Inferxe.',
    points: ['Provider replies checked; malformed ones are refused', 'Usage recorded as model, tokens, latency and cost, without the prompt text', 'Returned to you over HTTPS'] },
]

/** Platform areas and the roles that reach them, as enforced today (ACCESS_ROLES describes the same split). */
export type AccessRole = 'customer' | 'admin' | 'superadmin'
export const ACCESS_AREAS: { console: string; area: string; roles: AccessRole[] }[] = [
  { console: 'Customer console', area: 'Own workspace & deployments', roles: ['customer'] },
  { console: 'Customer console', area: 'Own files & storage', roles: ['customer'] },
  { console: 'Customer console', area: 'Own API keys', roles: ['customer'] },
  { console: 'Customer console', area: 'Own wallet', roles: ['customer'] },
  { console: 'Admin console', area: 'Customers', roles: ['admin', 'superadmin'] },
  { console: 'Admin console', area: 'GPU health', roles: ['admin', 'superadmin'] },
  { console: 'Admin console', area: 'Notifications', roles: ['admin', 'superadmin'] },
  { console: 'Admin console', area: 'Administrator accounts', roles: ['superadmin'] },
  { console: 'Admin console', area: 'Audit logs', roles: ['superadmin'] },
]

export interface Risk {
  id: string
  title: string
  l: number
  i: number
  mitigation: string
}
export const RISKS: Risk[] = [
  { id: 'R-01', title: 'Local vLLM / inference service failure', l: 3, i: 5, mitigation: 'Health checks, service monitoring and controlled recovery.' },
  { id: 'R-02', title: 'Provider outage', l: 3, i: 5, mitigation: 'Provider health checks and future eligible fallback.' },
  { id: 'R-03', title: 'Traffic spike / resource exhaustion', l: 4, i: 4, mitigation: 'Rate limits, quotas, queue and admission controls.' },
  { id: 'R-04', title: 'API security attack', l: 3, i: 5, mitigation: 'Authentication, authorization, validation, rate limits and monitoring.' },
  { id: 'R-05', title: 'Latency degradation', l: 3, i: 4, mitigation: 'P95/P99 monitoring and workload-aware GPU selection.' },
  { id: 'R-06', title: 'Provider pricing change', l: 3, i: 4, mitigation: 'Timestamped pricing and customer cost limits.' },
  { id: 'R-07', title: 'Incorrect GPU recommendation', l: 3, i: 4, mitigation: 'Compatibility rules, benchmark validation and a manual override path.' },
  { id: 'R-08', title: 'Billing / usage discrepancy', l: 3, i: 4, mitigation: 'Usage records, reconciliation and audit trail.' },
  { id: 'R-09', title: 'Provider concentration', l: 3, i: 4, mitigation: 'Provider abstraction and future multi-provider adapters.' },
  { id: 'R-10', title: 'Monitoring blind spot', l: 3, i: 4, mitigation: 'Centralized metrics, logs and alerts.' },
  { id: 'R-11', title: 'Credential compromise', l: 2, i: 5, mitigation: 'Secret storage, rotation, least privilege and audit logs.' },
  { id: 'R-12', title: 'Customer prompt / data exposure', l: 2, i: 5, mitigation: 'Minimize retention, encrypt data and apply access control.' },
  { id: 'R-13', title: 'Database / supporting service failure', l: 2, i: 5, mitigation: 'Backups, recovery and service monitoring.' },
  { id: 'R-14', title: 'Data residency / compliance gap', l: 2, i: 5, mitigation: 'Region-aware controls and compliance assessment.' },
  { id: 'R-15', title: 'Provider API / version change', l: 3, i: 3, mitigation: 'Adapter layer, contract tests and versioned integration.' },
]

export const KRIS = [
  { name: 'Provider error rate', detects: 'Provider instability', response: 'Reduce use, investigate, future failover.' },
  { name: 'vLLM error rate', detects: 'Local inference problems', response: 'Investigate model, service and GPU health.' },
  { name: 'P95 / P99 latency', detects: 'Performance degradation', response: 'Re-evaluate GPU and model fit.' },
  { name: 'Queue / resource utilization', detects: 'Capacity pressure', response: 'Throttle or scale where supported.' },
  { name: 'Auth failures', detects: 'Credential abuse', response: 'Throttle, investigate and rotate credentials.' },
  { name: 'Unusual request volume', detects: 'Abuse or accidental spike', response: 'Apply quotas and rate limits.' },
  { name: 'Usage-cost variance', detects: 'Billing issue', response: 'Reconcile and alert.' },
  { name: 'Deployment failure rate', detects: 'Provisioning / orchestration problems', response: 'Review provider API and state transitions.' },
]

export const RISK_OWNERS = [
  'Project / Risk Owner',
  'Platform / Backend Owner',
  'Inference / vLLM Owner',
  'Security Owner',
  'Data / DB Owner',
  'Provider Integration Owner',
  'Finance / Business Owner',
  'DevOps / Operations Owner',
]

export const TESTS = [
  { area: 'Authentication', t: 'Registration, login, token expiry, authorization and API-key revocation.' },
  { area: 'GPU recommendation', t: 'Minimum VRAM, model fit, invalid requirements and cost comparison.' },
  { area: 'Provisioning', t: 'Create, status, retry, timeout, duplicate-request and termination scenarios.' },
  { area: 'vLLM', t: 'Model loading, endpoint health, inference response and concurrency.' },
  { area: 'API', t: 'Validation, rate limits, error codes and timeout behaviour.' },
  { area: 'Performance', t: 'TTFT, tokens/sec, request latency and resource utilization.' },
  { area: 'Security', t: 'Secret exposure checks, unauthorized access and input validation.' },
  { area: 'Recovery', t: 'Provider/API failure, partial deployment and cleanup scenarios.' },
]

/* ── Solutions (DPR §4.5, image: Users / Clients) ─────── */
export const PERSONAS: { title: string; sub: string; headline: string; body: string; href: string; cta: string; points: string[] }[] = [
  {
    title: 'Developers',
    sub: 'Individuals & teams',
    headline: 'Build without infrastructure complexity.',
    body: 'Discover AI models, integrate LLM inference APIs, and access GPU compute without managing multiple providers.',
    href: '/developers',
    cta: 'Developer Hub',
    points: ['Unified model access', 'GPU-backed deployments (planned)', 'Developer-friendly APIs'],
  },
  {
    title: 'Enterprises',
    sub: 'Governance & policy',
    headline: 'Scale AI with control and confidence.',
    body: 'Manage AI model access and GPU resources with centralized visibility, cost control and infrastructure governance.',
    href: '/security',
    cta: 'Security & governance',
    points: ['Model and compute management', 'Usage and cost visibility', 'Enterprise governance (enterprise phase)'],
  },
  {
    title: 'Applications',
    sub: 'Via API',
    headline: 'Power applications with unified AI access.',
    body: 'Connect applications to LLM inference and GPU compute through integrated APIs for AI-powered workloads.',
    href: '/docs',
    cta: 'API documentation',
    points: ['Unified API access', 'LLM inference integration', 'Scalable GPU compute (planned)'],
  },
  {
    title: 'Researchers',
    sub: 'Benchmarks & experiments',
    headline: 'Make every AI experiment meaningful.',
    body: 'Explore AI models and compare GPU infrastructure using performance, latency and throughput insights.',
    href: '/gpus',
    cta: 'GPU catalogue & benchmarks',
    points: ['Model performance comparison (in progress)', 'GPU benchmarking (in progress)', 'Latency and throughput insights'],
  },
]

export const USE_CASES: { icon: LucideIcon; title: string; body: string }[] = [
  { icon: Brain, title: 'Model discovery', body: 'Explore available AI models, compare capabilities and identify the right LLM for your workload.' },
  { icon: Container, title: 'Managed deployment', body: 'Deploy AI workloads on GPU infrastructure with simplified setup and configuration.' },
  { icon: Bot, title: 'LLM inference', body: 'Access deployed AI models through the console or unified inference APIs.' },
  { icon: Receipt, title: 'GPU selection & cost estimation', body: 'Compare GPU options, evaluate pricing and select compute resources based on performance and budget.' },
  { icon: ServerCog, title: 'Deployment lifecycle', body: 'Monitor workload status and manage running deployments throughout their lifecycle.' },
  { icon: Network, title: 'Provider comparison', body: 'Compare LLM and GPU providers based on availability, pricing and performance.' },
]

export const SCENARIOS = [
  {
    tag: 'Developer team',
    title: 'Ship an assistant without learning GPU SKUs',
    steps: ['Pick a Qwen model and a context target', 'Inferxe sizes weights + KV cache and recommends a compatible GPU', 'Docker + vLLM deploy automatically', 'Call the OpenAI-compatible endpoint'],
  },
  {
    tag: 'Enterprise',
    title: 'Run it in India with a latency target',
    steps: ['Declare region and latency as policy', 'Placement filters to providers that satisfy both', 'Audit events record every provisioning action', 'Quotas and rate limits cap exposure'],
  },
  {
    tag: 'Research lab',
    title: 'Benchmark one model across GPU classes',
    steps: ['Select the model and quantization', 'Run on L4, L40S, H100 and H200', 'Compare TTFT, latency and tokens/sec', 'Feed results into routing decisions'],
  },
]

export const JOURNEY = ['Register', 'Describe workload', 'Review recommendation', 'Deploy', 'Run inference', 'Monitor cost', 'Stop & release']

/* ── India-first (DPR §3.2, §13.1) ────────────────────── */
export const INDIA_PROVIDERS = [
  { name: 'E2E Networks', fit: 'GPU cloud docs, multiple GPU generations, OpenAI-compatible GenAI API.' },
  { name: 'Yotta', fit: 'Sovereign, large-scale AI infrastructure with AI endpoints.' },
  { name: 'Cyfuture', fit: 'API-driven GPUaaS with documented provisioning/SDK patterns.' },
  { name: 'Tata Communications', fit: 'Enterprise and sovereign AI-cloud (Vayu) with GPUaaS.' },
  { name: 'Sify', fit: 'Enterprise GPUaaS across multiple service models.' },
  { name: 'NxtGen', fit: 'Enterprise GPUaaS candidate.' },
  { name: 'Neysa', fit: 'AI/GPU infrastructure suited to larger workloads.' },
  { name: 'Jio Platforms', fit: 'India-hosted GPU-accelerated cloud candidate.' },
]

/* ── Principles + references ──────────────────────────── */
export const PRINCIPLES: { icon: LucideIcon; title: string; body: string }[] = [
  { icon: Plug, title: 'Provider abstraction', body: 'Provider-specific code stays behind an adapter boundary — always.' },
  { icon: Layers, title: 'Stateless logic, durable state', body: 'Application logic stays stateless where practical; persistent state belongs in PostgreSQL.' },
  { icon: GitBranch, title: 'Explicit deployment states', body: 'Every resource has a known state, which prevents orphaned GPUs and surprise bills.' },
  { icon: Lock, title: 'Least-privilege by default', body: 'Credentials are scoped, stored in secret management and audited.' },
  { icon: Activity, title: 'Observable operations', body: 'Provisioning, deployment and inference all emit useful logs and metrics.' },
  { icon: Sparkles, title: 'Measured, not assumed', body: 'Routing decisions are validated against benchmark data, not datasheets.' },
]

export const REFERENCES: { group: string; items: { cite: string; note?: string }[] }[] = [
  {
    group: 'Research foundations',
    items: [
      { cite: 'Jiang et al. (2025). Demystifying Cost-Efficiency in LLM Serving over Heterogeneous GPUs. ICML 2025.' },
      { cite: 'Griggs et al. (2024). Mélange: Cost-Efficient LLM Serving by Exploiting GPU Heterogeneity. arXiv:2404.14527.' },
      { cite: 'Jiang, Fu & Yoneki (2026). BOute: Cost-Efficient LLM Serving with Heterogeneous LLMs and GPUs. MLSys 2026.' },
      { cite: 'Reddi et al. (2019). MLPerf Inference Benchmark. arXiv:1911.02549.' },
    ],
  },
  {
    group: 'Benchmarking & routing',
    items: [
      { cite: 'MLCommons. MLPerf Inference Benchmark Suite.' },
      { cite: 'Artificial Analysis. LLM Performance Leaderboard.' },
      { cite: 'OpenRouter and LiteLLM — unified APIs, routing, fallbacks and cost tracking across providers.' },
      { cite: 'vLLM Project. OpenAI-Compatible Server documentation.' },
    ],
  },
  {
    group: 'Security & risk',
    items: [
      { cite: 'NIST (2023). AI Risk Management Framework (AI RMF 1.0), NIST AI 100-1.' },
      { cite: 'OWASP Foundation (2023). OWASP API Security Top 10 — 2023.' },
    ],
  },
]

export const STACK_MARQUEE = [
  'NVIDIA GPUs',
  'vLLM',
  'Docker',
  'FastAPI',
  'PostgreSQL',
  'React',
  'TypeScript',
  'AWS Cognito',
  'Prometheus',
  'Grafana',
  'Redis',
  'Qwen',
  'Llama',
  'Mistral',
  'JarvisLabs',
  'OpenAPI',
]
