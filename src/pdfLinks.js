// Signed, expiring public links to a bill PDF: /api/pdf/<id>/<exp>/<sig>/<name>.pdf
// WhatsApp templates with a DOCUMENT header need a link Meta can download without logging in; the rest of the
// app is behind Cloudflare Access. The signature (HMAC of id + expiry, keyed from API_TOKEN) makes the link
// unguessable, and it stops working after `days`.
import { createHmac, timingSafeEqual } from 'node:crypto';

export function makePdfLinks({ secret, publicUrl = '', days = 7, now = () => Date.now() }) {
  const key = createHmac('sha256', String(secret ?? '')).update('samac-pdf-link-v1').digest();
  const sign = (id, exp) => createHmac('sha256', key).update(`${id}.${exp}`).digest('base64url');

  function link(id, name = 'bill.pdf') {
    const exp = Math.floor(now() / 1000) + days * 86400;
    return `${publicUrl}/api/pdf/${id}/${exp}/${sign(id, exp)}/${encodeURIComponent(name)}`;
  }

  function verify(id, exp, sig) {
    if (!secret || !Number.isInteger(id) || !/^\d+$/.test(String(exp)) || Number(exp) * 1000 < now()) return false;
    const want = Buffer.from(sign(id, Number(exp)));
    const got = Buffer.from(String(sig ?? ''));
    return got.length === want.length && timingSafeEqual(got, want);
  }

  return { link, verify };
}
