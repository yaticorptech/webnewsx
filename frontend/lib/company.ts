/**
 * Legal entity & contact details (owner-supplied, 2026-09-24). No postal address anywhere on the site (owner
 * 2026-10-05). Single source for /about, /contact and the Terms & Privacy pages — edit here only.
 */
export const COMPANY = {
  brand: "WebNewsX",
  legalName: "Webnews Network Private Limited",
  country: "India",
  // Owner 2026-12-01: contact@webnews.in is WebNewsX's public contact again (Google Play's news declaration needs an
  // email on /contact). Set to "" and every "write to us" falls back to the /contact page (CONTACT below).
  email: "contact@webnews.in" as string,
  social: [
    { key: "facebook", label: "WebNewsX on Facebook", href: "https://www.facebook.com/profile.php?id=61590461440147" },
    // @webnews_in belongs to webnews.in — a separate domain, not WebNewsX (owner 2026-11-20). Add WebNewsX's own here.
  ],
} as const;

/** Where "write to us" goes: the email when there is one, else the /contact page. */
export const CONTACT = COMPANY.email
  ? { href: `mailto:${COMPANY.email}`, label: COMPANY.email }
  : { href: "/contact", label: "our Contact us page" };
