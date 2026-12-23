// The shared mail layout, and the only place that writes mail markup. Callers describe a mail as data
// and `renderMail` writes the text and HTML parts from it, escaping every value in one place.
//
// - The display name is stored unsanitised and may reach raw HTML templates, so always `esc` it.
// - A tenant logo is served under `/api`. The bundled product mark is an SPA asset with no prefix.
// - The fallback mark is a PNG (scripts/render-email-mark.mjs) because Gmail does not render SVG images.
//
// Markup follows what mail clients agree on: tables for layout, inline styles, and a <style> block that
// only adds dark mode.
import type { AccentKey } from '@wikistead/types'
import type { EmailBranding } from './outbox.js'
import type { Lang } from '../locale.js'
import { buttonFallback, poweredBy } from './catalog.js'
import { DEFAULT_PRODUCT_NAME } from '../product-name.js'

export const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// Every control character (CR and LF among them) and the invisible formatting ones that reorder or hide text.
const UNSEEN = /[\p{Cc}\p{Zl}\p{Zp}\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/gu

/** Collapse to one line of visible text, for a subject or a name inside one. */
export const oneLine = (s: string): string => s.replace(UNSEEN, ' ').replace(/ {2,}/g, ' ').trim()

/** What this workspace is called in a mail: the tenant's display name, else the product's. */
export const brandName = (b: EmailBranding): string => oneLine(b.displayName ?? '') || b.productName

/** Absolute logo URL. Tenant logo (API path), else the bundled product mark (SPA asset). */
export const brandLogoUrl = (b: EmailBranding, baseUrl: string): string =>
  b.logoUrl ? `${baseUrl}/api${b.logoUrl}` : `${baseUrl}/icon-email.png`

/**
 * True when the mail carries the product's own identity (no tenant name or logo, product not renamed).
 * The header is then the bundled lockup image instead of the mark plus the name as text.
 */
export const wearsProductLockup = (b: EmailBranding): boolean =>
  !b.logoUrl && !b.displayName?.trim() && b.productName === DEFAULT_PRODUCT_NAME

/** The bundled lockup's box at the 24px it is drawn at (the PNG is 4x: 398 x 96). Outlook sizes by the attributes. */
const LOCKUP_EMAIL_WIDTH = 100

// ── The button's colour ─────────────────────────────────────────────────────────────

/** The product blue, and the light accent of every preset (apps/web/src/app/branding.ts, where a test holds the two equal). */
export const PRODUCT_BLUE = '#2563eb'
export const MAIL_ACCENTS: Record<AccentKey, string> = {
  blue: PRODUCT_BLUE, indigo: '#4f46e5', violet: '#7c3aed', green: '#16a34a', teal: '#0d9488', amber: '#d97706', rose: '#e11d48', slate: '#475569',
}
const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}
/** WCAG contrast of white text on this colour. */
export const contrastWithWhite = (hex: string): number => 1.05 / (luminance(hex) + 0.05)

/** The workspace's accent when white text on it is readable (WCAG AA, 4.5:1), else the product blue. */
export function buttonColour(b: EmailBranding): string {
  const accent = b.accentKey && Object.hasOwn(MAIL_ACCENTS, b.accentKey) ? MAIL_ACCENTS[b.accentKey as AccentKey] : undefined
  return accent && contrastWithWhite(accent) >= 4.5 ? accent : PRODUCT_BLUE
}

// ── What a mail is made of ──────────────────────────────────────────────────────────

/** Text, or a sentence around values that stand out (a name): `(v) => sentence(lang, v(name))`. Values are escaped and set in bold. */
export type MailText = string | ((v: (value: string) => string) => string)

export type MailBlock =
  /** Paragraphs: a blank line separates two, a newline breaks a line. */
  | { p: MailText }
  /** The main action. The address follows as text for clients that do not render the button. */
  | { button: { label: string; href: string } }
  /** A one-time code, on its own. */
  | { code: string }
  /** Secondary text: how long a link lives, who may ignore the mail. */
  | { note: MailText }
  /** One line per thing that happened, each with its link. */
  | { list: { meta: string; title: string; href: string }[] }

export type MailFooter =
  /** Plain words, a newline breaks a line. Never a link: the security mails' footer is this one. */
  | { text: string }
  /** An unsubscribe link minted by the caller, since the token's action differs per mail class
   *  (a digest mail must not carry a mentions token). */
  | { unsubscribe: { label: string; url: string; line: string } }

export interface MailArgs {
  branding: EmailBranding
  /** Null when the deployment has no address: the header is then the name alone, since a logo needs a URL. */
  baseUrl: string | null
  lang: Lang
  subject: string
  blocks: MailBlock[]
  footer?: MailFooter
}

export interface RenderedMail { subject: string; text: string; html: string }

// ── Drawing it ──────────────────────────────────────────────────────────────────────

const FONT = "system-ui,-apple-system,'Segoe UI',Roboto,'Hiragino Sans','Noto Sans JP',Meiryo,sans-serif"
const MUTED = '#59636e'
// Dark mode. `!important` because the light values are inline. The colours are the app's own dark theme.
const DARK = '@media (prefers-color-scheme:dark){'
  + '.wm-bg{background:#1e1e1e!important}.wm-card{background:#252526!important;border-color:#3a3a3a!important}'
  + '.wm-text,.wm-text p,.wm-text strong{color:#dddddd!important}.wm-text .wm-muted{color:#a6a6a6!important}.wm-rule{border-color:#3a3a3a!important}'
  + '.wm-link{color:#7ab8ff!important}.wm-code{background:#1e1e1e!important;color:#ffffff!important}'
  // Brighten the bundled mark on dark backgrounds. A tenant logo keeps a light background instead.
  + '.wm-mark{filter:brightness(1.8)}'
  + '.wm-logo{background:#ffffff!important;padding:4px!important;border-radius:4px!important}}'

/** A value's place in a sentence while the sentence is escaped, so the catalogue's own words go through `esc` too. */
const slot = (i: number): string => `\u0001${i}\u0001`
function inlineHtml(t: MailText): string {
  if (typeof t === 'string') return esc(t)
  const values: string[] = []
  const words = t((value) => { values.push(value); return slot(values.length - 1) })
  return esc(words).replace(/\u0001(\d+)\u0001/g, (_, i: string) => `<strong>${esc(values[Number(i)]!)}</strong>`)
}
const inlineText = (t: MailText): string => (typeof t === 'string' ? t : t((value) => value))
const paragraphs = (t: MailText, attrs: string): string =>
  inlineHtml(t).split('\n\n').map((p) => `<p ${attrs}>${p.split('\n').join('<br>')}</p>`).join('')

function button(label: string, href: string, args: MailArgs): string {
  const colour = buttonColour(args.branding)
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 16px"><tr>`
    // Outlook ignores a link's padding and corner radius: there the cell is the button, through mso-padding-alt and bgcolor.
    + `<td bgcolor="${colour}" style="border-radius:6px;background:${colour};mso-padding-alt:12px 22px">`
    + `<a href="${esc(href)}" style="display:inline-block;padding:12px 22px;border-radius:6px;background:${colour};color:#ffffff;font-size:15px;line-height:20px;font-weight:600;text-decoration:none">${esc(label)}</a>`
    + `</td></tr></table>`
    + `<p class="wm-muted" style="margin:0 0 16px;font-size:12px;line-height:1.5;color:${MUTED}">${esc(buttonFallback(args.lang))}<br>`
    + `<span style="word-break:break-all">${esc(href)}</span></p>`
}

function blockHtml(b: MailBlock, args: MailArgs): string {
  if ('p' in b) return paragraphs(b.p, 'style="margin:0 0 16px"')
  if ('note' in b) return paragraphs(b.note, `class="wm-muted" style="margin:0 0 16px;font-size:13px;line-height:1.6;color:${MUTED}"`)
  if ('button' in b) return button(b.button.label, b.button.href, args)
  if ('code' in b) {
    return `<p class="wm-code" style="margin:0 0 16px;padding:14px 16px;border-radius:6px;background:#f6f8fa;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:26px;line-height:1.3;font-weight:600;letter-spacing:4px;text-align:center">${esc(b.code)}</p>`
  }
  return b.list.map((i) => `<p class="wm-rule" style="margin:0;padding:12px 0;border-top:1px solid #d8dee4">`
    + `<span class="wm-muted" style="font-size:12px;color:${MUTED}">${esc(i.meta)}</span><br>`
    + `<a class="wm-link" href="${esc(i.href)}" style="color:${PRODUCT_BLUE};font-weight:600;text-decoration:none">${esc(i.title)}</a></p>`).join('')
}

function blockText(b: MailBlock): string {
  if ('p' in b) return inlineText(b.p)
  if ('note' in b) return inlineText(b.note)
  if ('button' in b) return `${b.button.label}:\n${b.button.href}`
  if ('code' in b) return b.code
  return b.list.map((i) => `${i.meta}: ${i.title}\n${i.href}`).join('\n\n')
}

function headerHtml(args: MailArgs): string {
  const name = esc(brandName(args.branding))
  if (args.baseUrl === null) return `<strong>${name}</strong>`
  if (wearsProductLockup(args.branding)) {
    return `<img class="wm-mark" src="${esc(`${args.baseUrl}/logo-email.png`)}" alt="${name}" width="${LOCKUP_EMAIL_WIDTH}" height="24" style="height:24px;width:${LOCKUP_EMAIL_WIDTH}px;vertical-align:middle">`
  }
  return `<img class="${args.branding.logoUrl ? 'wm-logo' : 'wm-mark'}" src="${esc(brandLogoUrl(args.branding, args.baseUrl))}" alt="${name}" height="24" style="height:24px;vertical-align:middle"> <strong style="vertical-align:middle">${name}</strong>`
}

function footerHtml(f: MailFooter | undefined, args: MailArgs): string {
  const words = !f ? ''
    : 'text' in f ? f.text.split('\n').map(esc).join('<br>')
      : `<a class="wm-muted" href="${esc(f.unsubscribe.url)}" style="color:${MUTED};text-decoration:underline">${esc(f.unsubscribe.label)}</a>`
  // Same rule as public pages: white-label tenants hide the product line.
  const powered = args.branding.whitelabel ? '' : esc(poweredBy(args.lang, args.branding.productName))
  return [words, powered].filter(Boolean).map((w, i) => {
    // One rule above the footer, however many lines it has.
    const [cls, rule] = i ? ['wm-muted', 'margin:8px 0 0'] : ['wm-muted wm-rule', 'margin:16px 0 0;padding-top:16px;border-top:1px solid #d8dee4']
    return `<p class="${cls}" style="${rule};font-size:12px;line-height:1.6;color:${MUTED}">${w}</p>`
  }).join('')
}

/** One mail, both parts, from one description. */
export function renderMail(args: MailArgs): RenderedMail {
  const subject = oneLine(args.subject)
  // Preview text shown beside the subject. Without it clients show the logo's alt text.
  const preheader = args.blocks[0] ? blockText(args.blocks[0]).split('\n')[0]! : ''
  const html = `<!doctype html><html lang="${args.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${esc(subject)}</title><style>${DARK}</style></head>`
    + `<body class="wm-bg" style="margin:0;padding:0;background:#f6f8fa">`
    + (preheader ? `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${esc(preheader)}</div>` : '')
    + `<table role="presentation" class="wm-bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f6f8fa"><tr><td align="center" style="padding:24px 12px">`
    // Outlook has no max-width: it gets a table that is 560 wide.
    + `<!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->`
    + `<table role="presentation" class="wm-card" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border:1px solid #d8dee4;border-radius:8px;border-collapse:separate"><tr>`
    + `<td class="wm-text" align="left" style="padding:24px;font-family:${FONT};font-size:15px;line-height:1.6;color:#1f2328;overflow-wrap:anywhere">`
    + `<p style="margin:0 0 20px">${headerHtml(args)}</p>`
    + args.blocks.map((b) => blockHtml(b, args)).join('')
    + footerHtml(args.footer, args)
    + `</td></tr></table><!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>`
  const footer = !args.footer ? '' : 'text' in args.footer ? args.footer.text : args.footer.unsubscribe.line
  const powered = args.branding.whitelabel ? '' : poweredBy(args.lang, args.branding.productName)
  const text = `${[brandName(args.branding), ...args.blocks.map(blockText), footer, powered].filter(Boolean).join('\n\n')}\n`
  return { subject, text, html }
}

/** What every outbox builder is given (outbox.ts resolves it once per message). */
export interface MailContext { tenantId: string; baseUrl: string | null; branding: EmailBranding; locale: Lang }

/** A notice from a workspace: `[name]` before the subject, the catalogue's body as paragraphs, then whatever else it carries. */
export const renderNotice = (ctx: Omit<MailContext, 'tenantId'>, subject: string, body: MailText, more: { button?: { label: string; href: string }; footer?: MailFooter } = {}): RenderedMail =>
  renderMail({
    branding: ctx.branding, baseUrl: ctx.baseUrl, lang: ctx.locale, subject: `[${brandName(ctx.branding)}] ${subject}`,
    blocks: [{ p: body }, ...(more.button ? [{ button: more.button }] : [])], footer: more.footer,
  })
