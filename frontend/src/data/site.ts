import {
  Layers,
  Workflow,
  Cpu,
  MessageSquareCode,
  Sparkles,
  type LucideIcon,
} from 'lucide-react'

/** Single source of truth for brand + site-wide config. */
export const SITE = {
  name: 'Inferxe',
  parent: 'Automatrix',
  domain: 'www.inferxe.com',
  url: 'https://www.inferxe.com',
  tagline: 'One API, many GPU providers.',
  stage: 'MVP in build',
  updated: 'October 2026',
  /**
   * Fill these in once confirmed — the UI hides anything left empty.
   * The pitch deck still has [email] / [founder] placeholders.
   */
  contactEmail: '',
  /** POST endpoint for the contact form (Formspree, Netlify, your API…). Set VITE_FORM_ENDPOINT. */
  formEndpoint: (import.meta.env.VITE_FORM_ENDPOINT as string | undefined) ?? '',
}

export interface NavLeaf {
  to: string
  title: string
  desc: string
  icon: LucideIcon
}
export type NavItem =
  | { label: string; to: string; items?: undefined }
  | { label: string; to?: undefined; items: NavLeaf[] }

export const NAV: NavItem[] = [
  {
    label: 'Product',
    items: [
      { to: '/platform', title: 'Platform', desc: 'Rent GPUs or call LLMs from one account', icon: Layers },
      { to: '/how-it-works', title: 'How it works', desc: 'How GPUs are chosen and LLM calls are billed', icon: Workflow },
      { to: '/gpus', title: 'GPU catalogue', desc: 'GPU specs, fit calculator and rates', icon: Cpu },
      { to: '/llm-portal', title: 'LLM Portal', desc: 'Many models, one API key, pay per token', icon: MessageSquareCode },
    ],
  },
  { label: 'Solutions', to: '/solutions' },
  {
    label: 'Pricing',
    items: [
      { to: '/pricing', title: 'GPU Pricing', desc: 'Compare live GPU rates and configurations', icon: Cpu },
      { to: '/llm-pricing', title: 'LLM Pricing', desc: 'Token-based pricing for hosted LLMs', icon: Sparkles },
    ],
  },
  { label: 'Docs', to: '/docs' },
  { label: 'Security', to: '/security' },
  { label: 'Company', to: '/company' },
]

export const FOOTER_COLS = [
  {
    title: 'Product',
    links: [
      { to: '/platform', label: 'Platform' },
      { to: '/how-it-works', label: 'How it works' },
      { to: '/gpus', label: 'GPU catalogue' },
      { to: '/llm-portal', label: 'LLM Portal' },
      { to: '/pricing', label: 'Pricing' },
    ],
  },
  {
    title: 'Company',
    links: [
      { to: '/company', label: 'Company' },
      { to: '/company#about-inferxe', label: 'About Inferxe' },
      { to: '/company#support', label: 'Support' },
      { to: '/contact', label: 'Contact' },
    ],
  },
  {
    title: 'Resources',
    links: [
      { to: '/gpus#studio', label: 'GPU fit calculator' },
      { to: '/pricing#estimator', label: 'Cost estimator' },
      { to: '/how-it-works#simulator', label: 'Routing simulator' },
      { to: '/security#risk', label: 'Risk framework' },
    ],
  },
]

export const PAGE_INDEX = [
  { to: '/', title: 'Home', kw: 'overview inferxe one api many gpu providers' },
  { to: '/platform', title: 'Platform', kw: 'marketplace gpu fit recommendation compare providers deploy model api notebooks cost adapter vllm' },
  { to: '/how-it-works', title: 'How it works', kw: 'workflow architecture lifecycle simulator pipeline' },
  { to: '/llm-portal', title: 'LLM Portal', kw: 'llm models api key playground tokens openai compatible' },
  { to: '/gpus', title: 'GPU catalogue', kw: 'nvidia l4 l40s h100 h200 b200 gb200 vram calculator' },
  { to: '/solutions', title: 'Solutions', kw: 'developers enterprises researchers use cases' },
  { to: '/pricing', title: 'Pricing', kw: 'cost estimator rates fee inr gpu hour' },
  { to: '/llm-pricing', title: 'LLM Pricing', kw: 'llm pricing tokens inference models rate api' },
  { to: '/docs', title: 'Docs', kw: 'documentation docs quick start guide api reference inference api keys ssh faq gpu llm models playground pricing' },
  { to: '/security', title: 'Security & trust', kw: 'security privacy risk reliability monitoring' },
  { to: '/company', title: 'Company', kw: 'company overview automatrix gpu compute decision layer' },
  { to: '/company#about-inferxe', title: 'About Inferxe', kw: 'about inferxe automatrix who we are unified access' },
  { to: '/company#how-it-works', title: 'Company · How It Works', kw: 'company workflow workload deployment steps' },
  { to: '/company#customer-stories', title: 'Customer Stories', kw: 'customer stories testimonials use cases trust' },
  { to: '/company#support', title: 'Support', kw: 'support help enquiries technical provider docs faq' },
  { to: '/company#product-updates', title: 'Product Updates', kw: 'product updates releases changelog what is new' },
  { to: '/company#contact', title: 'Company · Contact', kw: 'contact request access partnership provider' },
  { to: '/contact', title: 'Contact', kw: 'contact request access email partnership provider' },
  { to: '/developers', title: 'Developer Hub & API', kw: 'developers api docs vllm python sdk curl endpoints' },
  { to: '/roadmap', title: 'Infrastructure Roadmap', kw: 'roadmap blackwell b200 gb200 timeline sovereign' },
  { to: '/dashboard', title: 'Admin Console · Dashboard', kw: 'dashboard console telemetry clusters deployments admin' },
  { to: '/dashboard/app', title: 'Customer Console', kw: 'customer console dashboard overview usage api keys billing' },
  { to: '/dashboard/app/gpus', title: 'Dedicated GPU · GPU Marketplace', kw: 'gpu marketplace dedicated buy reserve l4 l40s h100 vram' },
  { to: '/dashboard/app/gpus/serverless', title: 'Serverless GPU · Overview', kw: 'gpu marketplace serverless endpoints workers autoscaling jobs' },
  { to: '/llm/models', title: 'LLM Catalog · LLM Portal', kw: 'models llm catalog llama qwen mistral deepseek vram weights' },
  { to: '/dashboard/app/deployments', title: 'Deployments · Dashboard', kw: 'deployments active running endpoints endpoints' },
  { to: '/dashboard/app/api-keys', title: 'API Keys · Dashboard', kw: 'api keys credentials tokens generate secret' },
  { to: '/dashboard/app/usage', title: 'Usage & Analytics · Dashboard', kw: 'analytics usage tokens requests latency metrics' },
  { to: '/dashboard/app/billing', title: 'Billing & Wallet · Dashboard', kw: 'wallet billing balance invoices payment transactions' },
  { to: '/dashboard/app/notifications', title: 'Notifications · Dashboard', kw: 'notifications alerts system messages health' },
  { to: '/dashboard/app/settings', title: 'Settings · Dashboard', kw: 'settings account profile password quotas budget preferences workspace organization' },
  { to: '/dashboard/users', title: 'Users Directory · Dashboard', kw: 'dashboard users list directory accounts members' },
  { to: '/dashboard/provider', title: 'Provider Management · Admin Portal', kw: 'provider management supply hardware listings admin' },
  { to: '/dashboard/provider/listings', title: 'Listings', kw: 'provider gpu llm listings models hardware sell supply' },
  { to: '/dashboard/provider/capacity', title: 'Capacity & Health', kw: 'provider capacity health maintenance nodes' },
  { to: '/dashboard/provider/earnings', title: 'Earnings & Payouts', kw: 'provider earnings payouts revenue gross net' },
  { to: '/login', title: 'Sign In · Console Authentication', kw: 'sign in login account authentication console session' },
  { to: '/signup', title: 'Create Account · Organization Registration', kw: 'sign up register create account organization onboard' },
  { to: '/privacy', title: 'Privacy', kw: 'privacy data retention' },
  { to: '/terms', title: 'Terms', kw: 'terms conditions' },
]
