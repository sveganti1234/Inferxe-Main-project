/**
 * Generates a high-resolution website-styled PNG image of an Inferxe compute order's details.
 * Mirrors the Inferxe console's Obsidian Emerald (dark) and Mint Sage (light) design tokens.
 */
import type { OrderView } from '../data/marketplace'

const LOGO_CLOUD_PATH =
  'M 546,246 L 519,281 L 499,314 L 481,352 L 471,380 L 468,394 L 535,394 L 546,366 L 560,339 L 584,304 L 609,275 L 629,256 L 654,236 L 682,218 L 721,199 L 740,192 L 774,183 L 813,178 L 848,178 L 879,182 L 912,190 L 937,199 L 962,211 L 993,231 L 1010,245 L 1033,268 L 1049,288 L 1066,315 L 1081,348 L 1090,378 L 1097,423 L 1140,423 L 1175,428 L 1217,441 L 1242,453 L 1258,463 L 1284,484 L 1312,516 L 1331,549 L 1344,584 L 1350,611 L 1352,653 L 1347,690 L 1333,733 L 1319,760 L 1292,796 L 1264,822 L 1233,842 L 1190,859 L 1152,866 L 774,866 L 718,929 L 1167,929 L 1203,922 L 1223,915 L 1274,890 L 1299,873 L 1326,850 L 1362,808 L 1380,779 L 1398,739 L 1411,691 L 1415,656 L 1414,616 L 1408,578 L 1398,545 L 1381,508 L 1364,480 L 1342,452 L 1315,426 L 1283,403 L 1244,383 L 1222,375 L 1181,365 L 1151,361 L 1134,308 L 1119,277 L 1100,247 L 1082,224 L 1061,202 L 1021,170 L 991,152 L 970,142 L 932,128 L 909,122 L 856,114 L 807,114 L 779,117 L 752,122 L 707,135 L 675,148 L 648,162 L 621,179 L 592,201 Z'

const LOGO_BAR_PATHS = [
  'M 190,862 L 192,872 L 200,887 L 215,900 L 235,907 L 640,907 L 663,902 L 682,894 L 700,883 L 715,871 L 733,852 L 749,829 L 755,815 L 757,798 L 751,780 L 742,770 L 731,764 L 718,761 L 285,762 L 259,770 L 241,780 L 230,788 L 211,807 L 194,835 L 190,852 Z',
  'M 206,500 L 210,511 L 220,522 L 229,527 L 238,529 L 716,528 L 733,524 L 750,516 L 762,508 L 782,488 L 793,473 L 802,456 L 806,434 L 803,421 L 797,410 L 788,402 L 769,395 L 468,395 L 467,393 L 466,395 L 313,395 L 294,399 L 276,406 L 257,417 L 240,431 L 226,446 L 210,471 L 206,484 Z',
  'M 98,677 L 105,695 L 116,707 L 129,714 L 141,717 L 478,716 L 494,712 L 508,706 L 540,684 L 557,666 L 567,652 L 573,637 L 574,622 L 568,605 L 557,593 L 543,586 L 534,584 L 183,585 L 161,591 L 147,598 L 130,610 L 120,620 L 107,637 L 101,649 L 98,660 Z',
  'M 577,710 L 582,716 L 585,717 L 911,717 L 923,715 L 939,710 L 954,702 L 972,689 L 988,673 L 1002,654 L 1009,641 L 1013,627 L 1013,614 L 1010,605 L 1003,594 L 992,587 L 983,584 L 669,584 L 657,589 L 651,595 L 623,648 L 608,669 L 578,702 Z',
]

export interface OrderCustomerProfile {
  full_name?: string | null
  email?: string | null
  organization_id?: string | null
}

interface OrderFieldItem {
  label: string
  value: string
  highlight?: 'accent' | 'mono' | 'settlement'
}

interface ThemePalette {
  bgTop: string
  bgBottom: string
  glowLeft: string
  glowRight: string
  gridLine: string
  cardBg: string
  cardBorder: string
  bannerBg: string
  tileBg: string
  tileBorder: string
  divider: string
  text: string
  text2: string
  text3: string
  accent: string
  accentSoft: string
  monoBg: string
  danger: string
  dangerSoft: string
  neutral: string
  neutralSoft: string
  logoCloud: string
  logoAccentA: string
  logoAccentC: string
  settlementText: string
  settlementBg: string
}

const DARK_PALETTE: ThemePalette = {
  bgTop: '#0b1711',
  bgBottom: '#07100c',
  glowLeft: 'rgba(114, 230, 172, 0.18)',
  glowRight: 'rgba(79, 201, 138, 0.12)',
  gridLine: 'rgba(126, 232, 186, 0.045)',
  cardBg: '#0d1913',
  cardBorder: 'rgba(190, 255, 220, 0.16)',
  bannerBg: 'rgba(18, 34, 25, 0.85)',
  tileBg: 'rgba(18, 34, 25, 0.56)',
  tileBorder: 'rgba(190, 255, 220, 0.09)',
  divider: 'rgba(190, 255, 220, 0.12)',
  text: '#f0f5f0',
  text2: '#b7c4bb',
  text3: '#9eada3',
  accent: '#72e6ac',
  accentSoft: 'rgba(114, 230, 172, 0.14)',
  monoBg: 'rgba(114, 230, 172, 0.10)',
  danger: '#ff8073',
  dangerSoft: 'rgba(255, 128, 115, 0.14)',
  neutral: '#b7c4bb',
  neutralSoft: 'rgba(183, 196, 187, 0.12)',
  logoCloud: '#eef4ee',
  logoAccentA: '#86efbf',
  logoAccentC: '#34c985',
  settlementText: '#86efac',
  settlementBg: 'rgba(16, 185, 129, 0.14)',
}

const LIGHT_PALETTE: ThemePalette = {
  bgTop: '#dce8df',
  bgBottom: '#e5eee7',
  glowLeft: 'rgba(19, 122, 80, 0.14)',
  glowRight: 'rgba(26, 143, 95, 0.10)',
  gridLine: 'rgba(15, 40, 28, 0.04)',
  cardBg: '#f7fbf8',
  cardBorder: 'rgba(15, 40, 28, 0.16)',
  bannerBg: 'rgba(232, 241, 235, 0.92)',
  tileBg: '#ffffff',
  tileBorder: 'rgba(15, 40, 28, 0.10)',
  divider: 'rgba(15, 40, 28, 0.11)',
  text: '#0f1d17',
  text2: '#26362e',
  text3: '#4a5b52',
  accent: '#137a50',
  accentSoft: 'rgba(19, 122, 80, 0.12)',
  monoBg: 'rgba(19, 122, 80, 0.09)',
  danger: '#b4372a',
  dangerSoft: 'rgba(180, 55, 42, 0.11)',
  neutral: '#4a5b52',
  neutralSoft: 'rgba(16, 44, 30, 0.08)',
  logoCloud: '#172b21',
  logoAccentA: '#1a9a68',
  logoAccentC: '#087b50',
  settlementText: '#0e6b45',
  settlementBg: 'rgba(19, 122, 80, 0.12)',
}

function getActivePalette(): ThemePalette {
  if (typeof document !== 'undefined') {
    const theme = document.querySelector('.cx-app')?.getAttribute('data-cx-theme')
    if (theme === 'light') return LIGHT_PALETTE
  }
  return DARK_PALETTE
}

function statusMeta(order: OrderView, palette: ThemePalette) {
  if (order.status === 'running') {
    return {
      pill: 'Running',
      description: 'Active instance reservation',
      fg: palette.accent,
      bg: palette.accentSoft,
    }
  }
  if (order.ended) {
    return {
      pill: 'Ended',
      description: 'Reserved time ended; deployment stopped and settled',
      fg: palette.accent,
      bg: palette.accentSoft,
    }
  }
  if (order.status === 'completed') {
    return {
      pill: 'Completed',
      description: 'Workload completed successfully',
      fg: palette.accent,
      bg: palette.accentSoft,
    }
  }
  if (order.status === 'cancelled') {
    return {
      pill: 'Cancelled',
      description: 'Cancelled before completion',
      fg: palette.danger,
      bg: palette.dangerSoft,
    }
  }
  return {
    pill: 'Archived',
    description: 'Archived record',
    fg: palette.neutral,
    bg: palette.neutralSoft,
  }
}

export function buildOrderDetailFields(
  order: OrderView,
  profile?: OrderCustomerProfile | null,
): OrderFieldItem[] {
  const status = statusMeta(order, DARK_PALETTE)
  const windowText =
    order.details?.start_date && order.details?.end_date
      ? `${order.details.start_date} → ${order.details.end_date}`
      : 'Not specified'

  const items: OrderFieldItem[] = [
    { label: 'ORDER ID', value: order.orderNumber, highlight: 'mono' },
    { label: 'CURRENT STATUS', value: status.description },
    { label: 'WORKLOAD', value: order.workload },
    { label: 'GPU HARDWARE CONFIGURATION', value: String(order.details?.specs || order.hardware) },
    { label: 'DATACENTER FACILITY', value: order.datacenterFacility },
    { label: 'ORDER DATE & TIME', value: String(order.details?.start_date || order.orderDate) },
    { label: 'DURATION', value: order.duration },
    { label: 'EXECUTION WINDOW', value: windowText },
    { label: 'ESTIMATED COST', value: order.estimatedCost, highlight: 'accent' },
    { label: 'ACTUAL COST', value: order.actualCost, highlight: 'accent' },
    { label: 'PAYMENT METHOD', value: String(order.details?.payment_method || 'Prepaid Compute Wallet') },
    {
      label: 'PAYMENT SETTLEMENT STATUS',
      value: String(order.details?.payment_status || 'Paid & Settled'),
      highlight: 'settlement',
    },
  ]

  if (order.details?.transaction_id) {
    items.push({ label: 'TRANSACTION REFERENCE', value: String(order.details.transaction_id), highlight: 'mono' })
  }
  if (order.details?.invoice_number) {
    items.push({ label: 'INVOICE NUMBER', value: String(order.details.invoice_number), highlight: 'mono' })
  }
  if (order.deploymentId) {
    items.push({ label: 'ASSOCIATED DEPLOYMENT', value: order.deploymentId, highlight: 'mono' })
  }
  if (profile?.full_name || profile?.email) {
    const accountSummary = [profile.full_name, profile.email].filter(Boolean).join(' · ')
    items.push({ label: 'CUSTOMER ACCOUNT', value: accountSummary })
  }

  return items
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = String(text || '').split(/\s+/).filter(Boolean)
  if (words.length === 0) return ['—']
  const lines: string[] = []
  let current = words[0]
  for (let i = 1; i < words.length; i++) {
    const candidate = `${current} ${words[i]}`
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate
    } else {
      lines.push(current)
      current = words[i]
    }
  }
  lines.push(current)
  return lines
}

function drawInferxeLogo(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  palette: ThemePalette,
) {
  if (typeof Path2D === 'undefined') return
  ctx.save()
  const scale = size / 1450
  ctx.translate(x - 31 * scale, y + 204 * scale)
  ctx.scale(scale, scale)

  ctx.fillStyle = palette.logoCloud
  ctx.fill(new Path2D(LOGO_CLOUD_PATH), 'evenodd')

  const grad = ctx.createLinearGradient(0, 0, 1450, 0)
  grad.addColorStop(0, palette.logoAccentA)
  grad.addColorStop(1, palette.logoAccentC)
  ctx.fillStyle = grad
  for (const d of LOGO_BAR_PATHS) {
    ctx.fill(new Path2D(d))
  }
  ctx.restore()
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** Standalone SVG fallback when Canvas 2D is unavailable (e.g. non-canvas environments). */
export function buildOrderDetailsSvg(
  order: OrderView,
  profile?: OrderCustomerProfile | null,
): string {
  const palette = getActivePalette()
  const status = statusMeta(order, palette)
  const fields = buildOrderDetailFields(order, profile)
  const rows = Math.ceil(fields.length / 2)
  const width = 1040
  const cardTop = 36
  const cardPad = 36
  const headerH = 74
  const bannerH = 92
  const rowH = 82
  const rowGap = 14
  const footerH = 44
  const cardH = cardPad * 2 + headerH + bannerH + 28 + rows * rowH + Math.max(0, rows - 1) * rowGap + 24 + footerH
  const totalH = cardH + cardTop * 2

  const tileSvg = fields
    .map((f, idx) => {
      const col = idx % 2
      const row = Math.floor(idx / 2)
      const colW = (width - cardTop * 2 - cardPad * 2 - 16) / 2
      const tx = cardTop + cardPad + col * (colW + 16)
      const ty = cardTop + cardPad + headerH + bannerH + 28 + row * (rowH + rowGap)
      const valColor = f.highlight === 'accent' ? palette.accent : f.highlight === 'settlement' ? palette.settlementText : palette.text
      return `<rect x="${tx}" y="${ty}" width="${colW}" height="${rowH}" rx="12" fill="${palette.tileBg}" stroke="${palette.tileBorder}"/>
<text x="${tx + 16}" y="${ty + 28}" fill="${palette.text3}" font-family="Inter, Arial, sans-serif" font-size="11" font-weight="600" letter-spacing="0.8">${escapeXml(f.label)}</text>
<text x="${tx + 16}" y="${ty + 56}" fill="${valColor}" font-family="Inter, Arial, sans-serif" font-size="15" font-weight="600">${escapeXml(f.value)}</text>`
    })
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${totalH}" viewBox="0 0 ${width} ${totalH}">
  <rect width="${width}" height="${totalH}" fill="${palette.bgBottom}"/>
  <rect x="${cardTop}" y="${cardTop}" width="${width - cardTop * 2}" height="${cardH}" rx="20" fill="${palette.cardBg}" stroke="${palette.cardBorder}"/>
  <text x="${cardTop + cardPad}" y="${cardTop + cardPad + 24}" fill="${palette.text}" font-family="Inter, Arial, sans-serif" font-size="22" font-weight="700">Infer<tspan fill="${palette.accent}">xe</tspan></text>
  <text x="${cardTop + cardPad}" y="${cardTop + cardPad + 44}" fill="${palette.text3}" font-family="Inter, Arial, sans-serif" font-size="11" letter-spacing="1">COMPUTE ORDER DETAILS · SOVEREIGN GPU INFRASTRUCTURE</text>
  <rect x="${cardTop + cardPad}" y="${cardTop + cardPad + headerH}" width="${width - (cardTop + cardPad) * 2}" height="${bannerH}" rx="14" fill="${palette.bannerBg}" stroke="${palette.tileBorder}"/>
  <text x="${cardTop + cardPad + 20}" y="${cardTop + cardPad + headerH + 34}" fill="${palette.text3}" font-family="monospace" font-size="13">${escapeXml(order.orderNumber)}</text>
  <text x="${cardTop + cardPad + 20}" y="${cardTop + cardPad + headerH + 64}" fill="${palette.text}" font-family="Inter, Arial, sans-serif" font-size="20" font-weight="700">${escapeXml(order.workloadHardware)}</text>
  <text x="${width - cardTop - cardPad - 20}" y="${cardTop + cardPad + headerH + 52}" text-anchor="end" fill="${status.fg}" font-family="Inter, Arial, sans-serif" font-size="13" font-weight="700">${escapeXml(status.pill)}</text>
  ${tileSvg}
  <text x="${cardTop + cardPad}" y="${cardTop + cardH - cardPad}" fill="${palette.text3}" font-family="Inter, Arial, sans-serif" font-size="12">Currency: ${escapeXml(order.currency)} · inferxe.com</text>
</svg>`
}

/** Render the order details card onto a crisp 2x HiDPI HTMLCanvasElement. */
export function renderOrderDetailsCanvas(
  order: OrderView,
  profile?: OrderCustomerProfile | null,
): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const palette = getActivePalette()
  const status = statusMeta(order, palette)
  const fields = buildOrderDetailFields(order, profile)

  const scale = 2
  const width = 1080
  const outerPad = 40
  const cardX = outerPad
  const cardY = outerPad
  const cardW = width - outerPad * 2
  const innerPad = 36
  const innerW = cardW - innerPad * 2
  const colGap = 16
  const colW = (innerW - colGap) / 2
  const bodyFont = "'Inter', Arial, Helvetica, sans-serif"
  const monoFont = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace"

  // Measure wrapped text height per row before drawing so long specs never overflow.
  ctx.font = `600 15px ${bodyFont}`
  const measured = fields.map((f) => {
    ctx.font = f.highlight === 'mono' ? `600 14px ${monoFont}` : `600 15px ${bodyFont}`
    const lines = wrapText(ctx, f.value, colW - 36)
    const height = Math.max(82, 46 + lines.length * 21 + 14)
    return { ...f, lines, height }
  })

  const rowHeights: number[] = []
  for (let i = 0; i < measured.length; i += 2) {
    const leftH = measured[i]?.height ?? 82
    const rightH = measured[i + 1]?.height ?? leftH
    rowHeights.push(Math.max(leftH, rightH))
  }

  const brandHeaderH = 74
  const bannerH = 92
  const rowGap = 14
  const gridHeight = rowHeights.reduce((sum, h) => sum + h, 0) + Math.max(0, rowHeights.length - 1) * rowGap
  const footerH = 44
  const cardH = innerPad + brandHeaderH + bannerH + 24 + gridHeight + 24 + footerH + innerPad
  const totalH = cardH + outerPad * 2

  canvas.width = width * scale
  canvas.height = totalH * scale
  ctx.scale(scale, scale)

  // 1. Background canvas + emerald ambient glow + subtle engineering grid
  const bgGrad = ctx.createLinearGradient(0, 0, 0, totalH)
  bgGrad.addColorStop(0, palette.bgTop)
  bgGrad.addColorStop(1, palette.bgBottom)
  ctx.fillStyle = bgGrad
  ctx.fillRect(0, 0, width, totalH)

  const g1 = ctx.createRadialGradient(width * 0.14, totalH * 0.06, 20, width * 0.14, totalH * 0.06, 520)
  g1.addColorStop(0, palette.glowLeft)
  g1.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = g1
  ctx.fillRect(0, 0, width, totalH)

  const g2 = ctx.createRadialGradient(width * 0.88, totalH * 0.16, 20, width * 0.88, totalH * 0.16, 460)
  g2.addColorStop(0, palette.glowRight)
  g2.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = g2
  ctx.fillRect(0, 0, width, totalH)

  ctx.strokeStyle = palette.gridLine
  ctx.lineWidth = 1
  for (let gx = 0; gx <= width; gx += 48) {
    ctx.beginPath()
    ctx.moveTo(gx, 0)
    ctx.lineTo(gx, totalH)
    ctx.stroke()
  }
  for (let gy = 0; gy <= totalH; gy += 48) {
    ctx.beginPath()
    ctx.moveTo(0, gy)
    ctx.lineTo(width, gy)
    ctx.stroke()
  }

  // 2. Main Glass Card
  ctx.save()
  ctx.shadowColor = 'rgba(0, 0, 0, 0.35)'
  ctx.shadowBlur = 32
  ctx.shadowOffsetY = 14
  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 20)
  ctx.fillStyle = palette.cardBg
  ctx.fill()
  ctx.restore()

  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 20)
  ctx.strokeStyle = palette.cardBorder
  ctx.lineWidth = 1.5
  ctx.stroke()

  // 3. Brand Header Row
  const topY = cardY + innerPad
  drawInferxeLogo(ctx, cardX + innerPad, topY + 2, 38, palette)

  ctx.font = `700 22px ${bodyFont}`
  ctx.fillStyle = palette.text
  const inferWidth = ctx.measureText('Infer').width
  ctx.fillText('Infer', cardX + innerPad + 50, topY + 24)
  ctx.fillStyle = palette.accent
  ctx.fillText('xe', cardX + innerPad + 50 + inferWidth, topY + 24)

  ctx.font = `600 10.5px ${bodyFont}`
  ctx.fillStyle = palette.text3
  ctx.fillText('COMPUTE ORDER DETAILS  ·  AUTOMATRIX SOVEREIGN INFRASTRUCTURE', cardX + innerPad + 50, topY + 42)

  // Right badge: OFFICIAL ORDER RECORD
  const badgeText = 'OFFICIAL ORDER RECORD'
  ctx.font = `700 10.5px ${bodyFont}`
  const badgeW = ctx.measureText(badgeText).width + 24
  const badgeX = cardX + cardW - innerPad - badgeW
  drawRoundedRect(ctx, badgeX, topY + 4, badgeW, 26, 999)
  ctx.fillStyle = palette.accentSoft
  ctx.fill()
  ctx.strokeStyle = palette.cardBorder
  ctx.lineWidth = 1
  ctx.stroke()
  ctx.fillStyle = palette.accent
  ctx.fillText(badgeText, badgeX + 12, topY + 21)

  // 4. Order Identity Banner
  const bannerY = topY + brandHeaderH
  drawRoundedRect(ctx, cardX + innerPad, bannerY, innerW, bannerH, 14)
  ctx.fillStyle = palette.bannerBg
  ctx.fill()
  ctx.strokeStyle = palette.tileBorder
  ctx.lineWidth = 1
  ctx.stroke()

  ctx.font = `600 13px ${monoFont}`
  ctx.fillStyle = palette.text3
  ctx.fillText(order.orderNumber, cardX + innerPad + 20, bannerY + 34)

  ctx.font = `700 20px ${bodyFont}`
  ctx.fillStyle = palette.text
  ctx.fillText(order.workloadHardware, cardX + innerPad + 20, bannerY + 66, innerW - 180)

  // Status Pill on banner right
  ctx.font = `700 13px ${bodyFont}`
  const pillLabel = order.status === 'running' ? `●  ${status.pill}` : status.pill
  const pillW = ctx.measureText(pillLabel).width + 28
  const pillX = cardX + innerPad + innerW - 20 - pillW
  const pillY = bannerY + (bannerH - 32) / 2
  drawRoundedRect(ctx, pillX, pillY, pillW, 32, 999)
  ctx.fillStyle = status.bg
  ctx.fill()
  ctx.fillStyle = status.fg
  ctx.fillText(pillLabel, pillX + 14, pillY + 20.5)

  // 5. Specification & Billing Detail Grid
  let cursorY = bannerY + bannerH + 24
  for (let r = 0; r < rowHeights.length; r++) {
    const rh = rowHeights[r]
    for (let c = 0; c < 2; c++) {
      const idx = r * 2 + c
      if (idx >= measured.length) continue
      const item = measured[idx]
      const tx = cardX + innerPad + c * (colW + colGap)
      const ty = cursorY

      drawRoundedRect(ctx, tx, ty, colW, rh, 12)
      ctx.fillStyle = palette.tileBg
      ctx.fill()
      ctx.strokeStyle = palette.tileBorder
      ctx.lineWidth = 1
      ctx.stroke()

      ctx.font = `600 10.5px ${bodyFont}`
      ctx.fillStyle = palette.text3
      ctx.fillText(item.label, tx + 18, ty + 26)

      if (item.highlight === 'mono') {
        ctx.font = `600 14px ${monoFont}`
        const lineText = item.lines.join(' ')
        const pillTextW = Math.min(colW - 36, ctx.measureText(lineText).width + 20)
        drawRoundedRect(ctx, tx + 18, ty + 38, pillTextW, 28, 7)
        ctx.fillStyle = palette.monoBg
        ctx.fill()
        ctx.fillStyle = palette.text
        ctx.fillText(lineText, tx + 28, ty + 57, colW - 56)
      } else if (item.highlight === 'settlement') {
        ctx.font = `600 13px ${bodyFont}`
        const lineText = item.lines.join(' ')
        const tagW = Math.min(colW - 36, ctx.measureText(lineText).width + 22)
        drawRoundedRect(ctx, tx + 18, ty + 38, tagW, 28, 6)
        ctx.fillStyle = palette.settlementBg
        ctx.fill()
        ctx.fillStyle = palette.settlementText
        ctx.fillText(lineText, tx + 29, ty + 57, colW - 56)
      } else {
        ctx.font = item.highlight === 'accent' ? `700 16px ${bodyFont}` : `500 14.5px ${bodyFont}`
        ctx.fillStyle = item.highlight === 'accent' ? palette.accent : palette.text
        item.lines.forEach((line, lineIdx) => {
          ctx.fillText(line, tx + 18, ty + 54 + lineIdx * 21)
        })
      }
    }
    cursorY += rh + rowGap
  }

  // 6. Divider + Footer
  const footerY = cardY + cardH - innerPad - footerH + 10
  ctx.strokeStyle = palette.divider
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(cardX + innerPad, footerY)
  ctx.lineTo(cardX + cardW - innerPad, footerY)
  ctx.stroke()

  ctx.font = `500 12px ${bodyFont}`
  ctx.fillStyle = palette.text3
  ctx.fillText(
    `Inferxe Sovereign Compute Infrastructure  ·  Currency: ${order.currency}  ·  Exported ${new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}`,
    cardX + innerPad,
    footerY + 28,
  )

  ctx.font = `600 12px ${monoFont}`
  ctx.fillStyle = palette.accent
  const domain = 'inferxe.com'
  const domainW = ctx.measureText(domain).width
  ctx.fillText(domain, cardX + cardW - innerPad - domainW, footerY + 28)

  return canvas
}

function downloadUrlAsFile(url: string, filename: string, revokeDelayMs = 1000) {
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  if (url.startsWith('blob:')) {
    setTimeout(() => URL.revokeObjectURL(url), revokeDelayMs)
  }
}

/**
 * Download an Inferxe website-styled image (.png in browsers with Canvas 2D, .svg fallback otherwise).
 */
export async function downloadOrderDetailsImage(
  order: OrderView,
  profile?: OrderCustomerProfile | null,
): Promise<{ filename: string; format: 'png' | 'svg' }> {
  const safeId = order.orderNumber.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'order'
  const canvas = renderOrderDetailsCanvas(order, profile)

  if (canvas) {
    const filename = `inferxe-order-${safeId}-details.png`
    const blob = await new Promise<Blob | null>((resolve) => {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob((b) => resolve(b), 'image/png')
      } else {
        resolve(null)
      }
    })
    if (blob) {
      downloadUrlAsFile(URL.createObjectURL(blob), filename)
      return { filename, format: 'png' }
    }
    if (typeof canvas.toDataURL === 'function') {
      const dataUrl = canvas.toDataURL('image/png')
      if (dataUrl.startsWith('data:image/png')) {
        downloadUrlAsFile(dataUrl, filename, 0)
        return { filename, format: 'png' }
      }
    }
  }

  const svg = buildOrderDetailsSvg(order, profile)
  const svgFilename = `inferxe-order-${safeId}-details.svg`
  const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  downloadUrlAsFile(URL.createObjectURL(svgBlob), svgFilename)
  return { filename: svgFilename, format: 'svg' }
}
