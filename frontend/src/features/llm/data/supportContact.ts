/**
 * Contact details shown on the LLM portal Support page: the one place to update them.
 *
 * Nothing here is confirmed yet. Set `confirmed: true` only once the company has verified a value; until then the
 * page labels it "To be confirmed" and shows it as plain text. The email becomes a mailto: link once confirmed, the
 * phone a tel: link once it has a number AND is confirmed.
 * (The site-wide SITE.contactEmail in src/data/site.ts is still empty for the same reason.)
 */
export interface SupportContactDetail {
  /** What the page shows. For the phone, a dialable number such as "+91 80 1234 5678", or null while unknown. */
  value: string | null
  /** Shown instead of the value while it is unknown. */
  placeholder: string
  confirmed: boolean
}

export const SUPPORT_CONTACT: {
  email: SupportContactDetail & { value: string }
  phone: SupportContactDetail
  hours: SupportContactDetail
} = {
  email: { value: 'support@inferxe.com', placeholder: 'support@inferxe.com', confirmed: false },
  phone: { value: null, placeholder: 'Phone number to be confirmed', confirmed: false },
  hours: { value: null, placeholder: 'Business hours to be confirmed (IST)', confirmed: false },
}

/** tel: needs the digits and a leading +, without spaces or punctuation. */
export const telHref = (phone: string) => `tel:${phone.replace(/[^\d+]/g, '')}`
