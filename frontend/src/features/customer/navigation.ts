/**
 * Single source of truth for the customer console's sections: routes, labels, icons,
 * grouping and — importantly — an honest availability label for each section.
 *
 * Availability describes the nature of the data a section shows:
 *  - live:        real data from the customer's Inferxe account / services
 *  - reference:   static reference information (not live availability or pricing)
 *  - simulated:   backed by records, but the underlying runtime is simulated
 *  - unavailable: the capability does not exist yet
 */
import {
  Activity,
  BellRing,
  Bookmark,
  CreditCard,
  Cpu,
  FlaskConical,
  Gift,
  HardDrive,
  HelpCircle,
  KeyRound,
  LayoutDashboard,
  Receipt,
  Rocket,
  Server,
  Settings2,
  ShieldCheck,
  SquareTerminal,
  UserRound,
  Wallet,
  Zap,
  type LucideIcon,
} from 'lucide-react'

/** Base path of the console; also the customer landing page (see home.ts). */
export const CONSOLE_BASE = '/dashboard/app'

export type Availability = 'live' | 'reference' | 'simulated' | 'unavailable'

export type SectionId =
  | 'overview'
  | 'gpus'
  | 'serverless-gpus'
  | 'serverless-endpoints'
  | 'serverless-profiles'
  | 'serverless-jobs'
  | 'serverless-usage'
  | 'playground'
  | 'deployments'
  | 'wishlist'
  | 'storage'
  | 'orders'
  | 'api-keys'
  | 'ssh-keys'
  | 'usage'
  | 'developer'
  | 'billing'
  | 'checkout'
  | 'rewards'
  | 'notifications'
  | 'profile'
  | 'settings'
  | 'help'

export type NavSubmenuId = 'gpu-marketplace'

export interface NavSubmenuMeta {
  id: NavSubmenuId
  label: string
  icon: LucideIcon
}

export const NAV_SUBMENUS: Record<NavSubmenuId, NavSubmenuMeta> = {
  'gpu-marketplace': {
    id: 'gpu-marketplace',
    label: 'GPU Marketplace',
    icon: Cpu,
  },
}

export interface ConsoleSection {
  id: SectionId
  label: string
  /** Relative to CONSOLE_BASE ('' = index). */
  path: string
  icon: LucideIcon
  /** Sidebar group (also the first breadcrumb). Five compact groups; see NAV_GROUPS for their order. */
  group: 'General' | 'Compute & AI' | 'Orders & Billing' | 'Development' | 'Settings & Support'
  /** Optional expandable parent submenu within `group` (e.g. GPU Marketplace, Serverless GPU). */
  parentId?: NavSubmenuId
  parentLabel?: string
  /** Ordered parent labels shown between group and section in breadcrumbs. */
  breadcrumbParents?: string[]
  availability: Availability
  /** Short description used in headers and the workspace hub. */
  description: string
  /** Plain-language note explaining the availability label. */
  availabilityNote: string
  /** What the finished section will provide (shown on in-progress previews). */
  capabilities: string[]
  /**
   * Routable but not listed in the sidebar (reached through in-page links and legacy redirects).
   * Its breadcrumb still uses `group`.
   */
  hideInNav?: boolean
}

export const CONSOLE_SECTIONS: ConsoleSection[] = [
  {
    id: 'overview',
    label: 'Overview',
    path: '',
    icon: LayoutDashboard,
    group: 'General',
    availability: 'live',
    description: 'Your account, services and recent activity at a glance.',
    availabilityNote: 'Built from your live workspace data.',
    capabilities: ['Account and organization status', 'Wallet balance and recent activity', 'Inference usage summary from real requests'],
  },
  {
    id: 'gpus',
    label: 'Dedicated GPU',
    path: 'gpus',
    icon: Server,
    group: 'Compute & AI',
    parentId: 'gpu-marketplace',
    parentLabel: 'GPU Marketplace',
    breadcrumbParents: ['GPU Marketplace'],
    availability: 'live',
    description: 'Dedicated GPU capacity listed by Inferxe providers.',
    availabilityNote: 'Shows real provider listings. No capacity is listed yet.',
    capabilities: ['Live provider listings with region and specifications', 'Save listings to compare later'],
  },
  {
    id: 'serverless-gpus',
    label: 'Serverless GPU',
    path: 'gpus/serverless',
    icon: Zap,
    group: 'Compute & AI',
    parentId: 'gpu-marketplace',
    parentLabel: 'GPU Marketplace',
    breadcrumbParents: ['GPU Marketplace'],
    availability: 'unavailable',
    description: 'Autoscaling serverless GPU endpoints, workers, and usage overview.',
    availabilityNote: 'Serverless endpoint provisioning and execution APIs are not connected yet.',
    capabilities: [
      'Overview of endpoints, workers and GPU usage',
      'Quick access to Inferxe Hub templates and reference GPU profiles',
      'Endpoint creation workflow preview pending backend orchestration',
    ],
  },
  {
    id: 'serverless-endpoints',
    label: 'My Endpoints',
    path: 'gpus/serverless/endpoints',
    icon: Zap,
    group: 'Compute & AI',
    parentId: 'gpu-marketplace',
    parentLabel: 'Serverless GPU',
    breadcrumbParents: ['GPU Marketplace', 'Serverless GPU'],
    hideInNav: true,
    availability: 'unavailable',
    description: 'Manage serverless inference workers, scaling bounds, and custom containers.',
    availabilityNote: 'Serverless endpoint provisioning APIs are not connected yet.',
    capabilities: ['Configure custom container endpoints and worker scaling', 'Monitor endpoint worker bounds and timeouts'],
  },
  {
    id: 'serverless-profiles',
    label: 'GPU Profiles',
    path: 'gpus/serverless/profiles',
    icon: Cpu,
    group: 'Compute & AI',
    parentId: 'gpu-marketplace',
    parentLabel: 'Serverless GPU',
    breadcrumbParents: ['GPU Marketplace', 'Serverless GPU'],
    hideInNav: true,
    availability: 'reference',
    description: 'Reference hardware profiles supported for serverless GPU workers.',
    availabilityNote: 'Static reference hardware profiles. Live serverless pricing and capacity require backend integration.',
    capabilities: ['Compare VRAM, architecture and memory bandwidth', 'Start endpoint configuration with a selected GPU profile'],
  },
  {
    id: 'serverless-jobs',
    label: 'Jobs',
    path: 'gpus/serverless/jobs',
    icon: Activity,
    group: 'Compute & AI',
    parentId: 'gpu-marketplace',
    parentLabel: 'Serverless GPU',
    breadcrumbParents: ['GPU Marketplace', 'Serverless GPU'],
    hideInNav: true,
    availability: 'unavailable',
    description: 'Execution queue, worker cold-start timing, and recent serverless jobs.',
    availabilityNote: 'Job execution telemetry is not connected yet.',
    capabilities: ['Track queued, running and completed serverless jobs once backend telemetry is enabled'],
  },
  {
    id: 'serverless-usage',
    label: 'Usage & Billing',
    path: 'gpus/serverless/usage',
    icon: Wallet,
    group: 'Compute & AI',
    parentId: 'gpu-marketplace',
    parentLabel: 'Serverless GPU',
    breadcrumbParents: ['GPU Marketplace', 'Serverless GPU'],
    hideInNav: true,
    availability: 'unavailable',
    description: 'Serverless GPU compute time, completed job counts, and rate status.',
    availabilityNote: 'Per-second serverless billing and metering are not configured yet.',
    capabilities: ['Monitor serverless compute usage and workspace wallet charges once connected'],
  },
  {
    id: 'playground',
    label: 'Inference Playground',
    path: 'playground',
    icon: FlaskConical,
    group: 'Compute & AI',
    // Served in the standalone LLM Portal (/llm/playground); hidden from the GPU Portal sidebar while kept routable.
    hideInNav: true,
    availability: 'live',
    description: 'Send prompts to the Inferxe inference API with your API key.',
    availabilityNote: 'Calls the real inference API. Availability depends on the model provider.',
    capabilities: ['Prompt the inference API with one of your API keys', 'See token usage and latency for each response'],
  },
  {
    id: 'deployments',
    label: 'Deployments',
    path: 'deployments',
    icon: Rocket,
    group: 'Compute & AI',
    availability: 'unavailable',
    description: 'Dedicated model deployments on reserved GPU capacity.',
    availabilityNote: 'Deployment provisioning is not available yet.',
    capabilities: ['Read-only view of your deployment records', 'Provisioning controls once the backend supports them'],
  },
  {
    id: 'wishlist',
    label: 'Wishlist',
    path: 'wishlist',
    icon: Bookmark,
    group: 'Compute & AI',
    availability: 'live',
    description: 'Review your bookmarked GPU listings for quick deployment.',
    availabilityNote: 'Bookmarked GPU instances saved for instant comparison and deployment.',
    capabilities: [
      'Saved GPU instances inventory and specifications',
      'One-click deployment navigation',
      'Remove and toggle bookmarks in sync with GPU Marketplace',
    ],
  },
  {
    id: 'storage',
    label: 'Workspace storage',
    path: 'storage',
    icon: HardDrive,
    group: 'Compute & AI',
    availability: 'live',
    description: 'Manage persistent workspace files, datasets, model weights, and scripts.',
    availabilityNote: 'Real customer-isolated cloud storage backed by your workspace quota.',
    capabilities: [
      'Upload datasets, weights, scripts, and documents',
      'Organize files into folders with path navigation',
      'Secure signed URL downloads and file deletion',
      'Real-time workspace storage capacity and utilization tracking',
    ],
  },
  {
    id: 'api-keys',
    label: 'API Keys',
    path: 'api-keys',
    icon: KeyRound,
    group: 'Development',
    availability: 'live',
    description: 'Create and revoke keys for the Inferxe inference API.',
    availabilityNote: 'Manages your real API keys.',
    capabilities: ['Create keys (secret shown once)', 'Revoke keys', 'Quick-start code for the inference API'],
  },
  {
    id: 'ssh-keys',
    label: 'SSH Keys',
    path: 'ssh-keys',
    icon: ShieldCheck,
    group: 'Development',
    // The sidebar's single SSH entry is "SSH Keys & Notebooks" (developer); this page stays routable
    // because Deployments links to it and the legacy /dashboard/ssh-keys redirect lands here.
    hideInNav: true,
    availability: 'live',
    description: 'Configure demo SSH credentials for compute cluster access.',
    availabilityNote: 'Register public keys to enable secure terminal and container shell pairing.',
    capabilities: [
      'Register OpenSSH public keys (ed25519, RSA)',
      'Display key fingerprints and public snippets',
      'One-click copy and secure removal',
    ],
  },
  {
    id: 'developer',
    label: 'SSH Keys & Notebooks',
    path: 'developer',
    icon: SquareTerminal,
    group: 'Development',
    availability: 'simulated',
    description: 'SSH public keys and notebook sessions for GPU workspaces.',
    availabilityNote: 'SSH keys are real; the notebook runtime is simulated.',
    capabilities: ['Add and remove SSH public keys', 'Create, start and stop notebook sessions (simulated runtime)'],
  },
  {
    id: 'orders',
    label: 'Orders & Purchase History',
    path: 'orders',
    icon: Receipt,
    group: 'Orders & Billing',
    availability: 'live',
    description: 'Track active, completed, cancelled, and archived compute orders.',
    availabilityNote: 'Real-time compute order records and lifecycle tracking.',
    capabilities: ['Complete compute order history', 'Filter by status: Running, Completed, Cancelled, Archived', 'View hardware, datacenter, and payment details', 'Archive and invoice inspection'],
  },
  {
    id: 'usage',
    label: 'Usage & Analytics',
    path: 'usage',
    icon: Activity,
    group: 'General',
    // Usage & Analytics is embedded directly on the Overview page (/dashboard/app#usage-analytics);
    // hidden from the Orders & Billing sidebar while keeping /dashboard/app/usage routable.
    hideInNav: true,
    availability: 'live',
    description: 'Requests, tokens, latency and reliability of your inference traffic.',
    availabilityNote: 'Computed from your recorded inference requests. Pricing is not configured yet.',
    capabilities: ['Requests and tokens over time', 'Per-model breakdown', 'Latency and success rate', 'Request log'],
  },
  {
    id: 'notifications',
    label: 'Notifications',
    path: 'notifications',
    icon: BellRing,
    group: 'Development',
    // Accessible via the top-right notification bell icon rather than the sidebar menu.
    hideInNav: true,
    availability: 'live',
    description: 'Account, wallet and platform notifications.',
    availabilityNote: 'Your real notification feed.',
    capabilities: ['Notification inbox with unread filter', 'Mark as read and dismiss'],
  },
  {
    id: 'billing',
    label: 'Billing & Wallet',
    path: 'billing',
    icon: Wallet,
    group: 'Orders & Billing',
    availability: 'live',
    description: 'Wallet balance, transaction history, referral rewards, creator trials and coupon codes.',
    availabilityNote: 'Real balance and transactions, plus referral discounts and promotional coupon codes.',
    capabilities: ['Wallet balance', 'Transaction ledger', 'Referral discounts & creator trial codes', 'Promotional coupon codes'],
  },
  {
    id: 'checkout',
    label: 'Payment & Checkout',
    path: 'checkout',
    icon: CreditCard,
    group: 'Orders & Billing',
    // GPU duration, coupon, and wallet payment are integrated directly into the GPU deployment flow.
    hideInNav: true,
    availability: 'live',
    description: 'Simulated payment processing with demo coupon discounts.',
    availabilityNote: 'Simulated payment processing with demo coupon discounts and sovereign GPU capacity reservation.',
    capabilities: [
      'Dedicated compute reservation by duration',
      'Promotional coupon codes and discount calculations',
      'Prepaid wallet and corporate credit card payment methods',
      'Instant order registration in orders ledger',
    ],
  },
  {
    id: 'rewards',
    label: 'Rewards & Discounts',
    path: 'rewards',
    icon: Gift,
    group: 'Orders & Billing',
    // Embedded inside Billing & Wallet (/dashboard/app/billing#rewards-discounts); hidden from sidebar while keeping legacy redirects working.
    hideInNav: true,
    availability: 'live',
    description: 'Referral discounts, coupon codes and creator trial codes.',
    availabilityNote: 'Referral tracking, promotional discount coupons, and 1-hour creator trials.',
    capabilities: [
      'Personal referral link and tracking counter',
      'Earned referral compute discount tracker',
      'Creator and YouTuber 1-hour trial activation',
      'Active coupon codes directory',
    ],
  },
  {
    id: 'profile',
    label: 'Profile & Settings',
    path: 'profile',
    icon: UserRound,
    group: 'Settings & Support',
    hideInNav: true,
    availability: 'live',
    description: 'Manage your personal account details, avatar, and role.',
    availabilityNote: 'Real customer profile, organization details, and session security.',
    capabilities: [
      'Personal profile details and dynamic avatar initials',
      'Corporate SSO-managed email and organization preferences',
      'Change account password with real-time strength validation',
      'Sovereign tenant security enclave status and JWT token inspection',
    ],
  },
  {
    id: 'settings',
    label: 'Settings',
    path: 'settings',
    icon: Settings2,
    group: 'Settings & Support',
    availability: 'live',
    description: 'Manage your personal profile, account security, workspace preferences and quotas.',
    availabilityNote: 'Account settings, security credentials, workspace preferences and organization details.',
    capabilities: [
      'Personal profile details, SSO-managed email and dynamic avatar',
      'Account password management and JWT session inspection',
      'Monthly spending limits, API CORS origins and telemetry alerts',
      'Workspace organization details, account status and limits',
      'Frequently asked questions, support hub and AI chatbot assistance',
    ],
  },
  {
    id: 'help',
    label: 'Chatbot & Help',
    path: 'help',
    icon: HelpCircle,
    group: 'Settings & Support',
    // Accessible inside Settings (?section=help) beside Workspace Settings; hidden from the sidebar while /dashboard/app/help stays routable.
    hideInNav: true,
    availability: 'reference',
    description: 'Frequently asked questions, architecture guidelines, and support.',
    availabilityNote: 'Technical architecture, pricing guarantees, hardware specifications, and API documentation.',
    capabilities: [
      'Technical architecture and sovereign compute guidelines',
      'Frequently asked questions and support',
      'Developer documentation and OpenAI SDK reference',
      'Interactive AI Chatbot assistant',
    ],
  },
]

export const NAV_GROUPS: ConsoleSection['group'][] = ['General', 'Compute & AI', 'Orders & Billing', 'Development', 'Settings & Support']

export function sectionHref(section: Pick<ConsoleSection, 'path'>): string {
  return section.path ? `${CONSOLE_BASE}/${section.path}` : CONSOLE_BASE
}

export function getSection(id: SectionId): ConsoleSection {
  const section = CONSOLE_SECTIONS.find((s) => s.id === id)
  if (!section) throw new Error(`Unknown console section: ${id}`)
  return section
}

/** Resolve the section for a pathname inside the console (null when not a known section). */
export function sectionForPath(pathname: string): ConsoleSection | null {
  const normalised = pathname.replace(/\/+$/, '')
  if (normalised === CONSOLE_BASE) return getSection('overview')
  if (!normalised.startsWith(`${CONSOLE_BASE}/`)) return null
  const rest = normalised.slice(CONSOLE_BASE.length + 1)
  return (
    CONSOLE_SECTIONS.find((s) => s.path === rest) ??
    CONSOLE_SECTIONS.find((s) => s.path === rest.split('/')[0]) ??
    null
  )
}

/**
 * Availability shown for a section, refined with live signals where they exist
 * (e.g. the playground cannot run while the model provider is not configured).
 */
export function effectiveAvailability(section: ConsoleSection, signals: { inferenceAvailable?: boolean | null }): Availability {
  if (section.id === 'playground' && signals.inferenceAvailable === false) return 'unavailable'
  return section.availability
}
