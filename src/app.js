import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { makeAuth } from './auth.js';
import { makeService, HttpError } from './service.js';
import { parseEndesaBill, KIND_LABELS } from './parseEndesaBill.js';
import { parseGasBill } from './parseGasBill.js';
import { pdfText } from './pdf.js';
import { downloadBillPdf, EndesaError } from './endesa.js';
import { formatEur, parseAmount, parseDecimal } from './money.js';
import { parseReading } from './parseReading.js';
import { makeWhatsApp } from './whatsapp.js';
import { makeInbound } from './inbound.js';
import { makeAdmin, ROLES, ROLE_LABELS } from './admin.js';
import { makeT, formatMoney, formatNumber, pickLang, LANGS } from './i18n.js';
import { makeMailChecker, makeImapFetcher } from './mailcheck.js';
import { makePdfLinks } from './pdfLinks.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

const STATUS_LABELS = {
  awaiting_reading: 'Waiting for neighbor photo',
  awaiting_confirmation: 'Waiting for confirmation',
  ready: 'Calculated, not sent',
  sent: 'Sent',
  superseded: 'Replaced',
  error: 'Error',
};

const imageExt = (mime = '') => ({ 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic' }[mime] ?? 'jpg');
const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = parseDecimal(String(v));
  return Number.isFinite(n) ? n : null;
};
/** Meter readings: "12,445" / "12.445" are thousands separators. */
const readingNum = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  return v === undefined || v === null || String(v).trim() === '' ? null : parseReading(String(v));
};

export function configFromEnv(env = process.env) {
  const prod = env.NODE_ENV === 'production';
  return {
    port: Number(env.PORT || 3000),
    dataDir: env.DATA_DIR || '/data',
    publicUrl: (env.PUBLIC_URL || '').replace(/\/$/, ''),
    adminEmail: env.ADMIN_EMAIL || 'yann.klein@me.com',
    apiToken: env.API_TOKEN || '',
    endesaNie: env.ENDESA_NIE || '',
    // NIE of the Energía XXI gas contract holder; defaults to ENDESA_NIE (same holder)
    gasNie: env.GAS_NIE || '',
    cfTeamDomain: env.CF_ACCESS_TEAM_DOMAIN || '',
    cfAud: env.CF_ACCESS_AUD || '',
    n8nSendWebhookUrl: env.N8N_SEND_WEBHOOK_URL || '',
    n8nWebhookToken: env.N8N_WEBHOOK_TOKEN || '',
    waPhoneNumberId: env.WA_PHONE_NUMBER_ID || '',
    graphVersion: env.GRAPH_API_VERSION || 'v27.0',
    waTemplateLang: env.WA_TEMPLATE_LANG || 'en',
    // Approved gas template with the PDF as header (samac_gas_split). Empty = send gas as a samac_notice text.
    waGasTemplate: env.WA_GAS_TEMPLATE || '',
    neighborSendsPhoto: env.NEIGHBOR_SENDS_PHOTO === 'true',
    // iCloud inbox check for Endesa bills (app-specific password from appleid.apple.com)
    imapUser: env.IMAP_USER || '',
    imapPassword: env.IMAP_PASSWORD || '',
    imapHost: env.IMAP_HOST || 'imap.mail.me.com',
    imapPort: Number(env.IMAP_PORT || 993),
    imapMailbox: env.IMAP_MAILBOX || 'INBOX',
    mailFrom: env.MAIL_FROM || 'factura@factura.endesaclientes.com',
    gasMailFrom: env.GAS_MAIL_FROM || 'factura@factura.energiaxxi.com',
    mailDays: Number(env.MAIL_DAYS || 40),
    mailCheckMinutes: Number(env.MAIL_CHECK_MINUTES || 15),
    devUserEmail: prod ? '' : env.DEV_USER_EMAIL || '',
  };
}

export function createApp(config, { fetchImpl = fetch, fetchMessages } = {}) {
  const db = openDb(config.dataDir);
  const svc = makeService({ db, dataDir: config.dataDir, publicUrl: config.publicUrl });
  const auth = makeAuth(config);
  const wa = makeWhatsApp({ phoneNumberId: config.waPhoneNumberId, graphVersion: config.graphVersion, lang: config.waTemplateLang });
  // Signed, expiring public links to gas PDFs (Meta downloads the PDF of the WhatsApp template from there)
  const pdfLinks = makePdfLinks({ secret: config.apiToken, publicUrl: config.publicUrl });
  const inbound = makeInbound({
    svc, wa, publicUrl: config.publicUrl, endesaNie: config.endesaNie, gasNie: config.gasNie, fetchImpl, neighborSendsPhoto: config.neighborSendsPhoto,
    gasTemplate: config.waGasTemplate, pdfLink: config.apiToken && config.publicUrl ? pdfLinks.link : null,
  });
  const admin = makeAdmin({ db, svc, dataDir: config.dataDir });

  /** WhatsApp messages go out through n8n's "Send split" webhook (it holds the Meta token). */
  async function sendOutbox(outbox, extra = {}) {
    if (!outbox?.length) return { ok: true, status: 204 };
    if (!config.n8nSendWebhookUrl) throw new HttpError(500, 'N8N_SEND_WEBHOOK_URL is not configured.');
    const r = await fetchImpl(config.n8nSendWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Samac-Token': config.n8nWebhookToken },
      body: JSON.stringify({ ...extra, outbox }),
    });
    if (!r.ok) throw Object.assign(new Error(`n8n answered ${r.status}`), { status: r.status });
    return { ok: true, status: r.status };
  }

  const mailConfigured = Boolean(fetchMessages || (config.imapUser && config.imapPassword));
  const mail = makeMailChecker({
    db, inbound, sendOutbox, noticeToYann: inbound.noticeToYann, markSent: (id) => svc.markSent(id),
    fetchMessages: fetchMessages ?? makeImapFetcher({
      host: config.imapHost, port: config.imapPort, user: config.imapUser, password: config.imapPassword,
      mailbox: config.imapMailbox, from: [config.mailFrom, config.gasMailFrom ?? 'factura@factura.energiaxxi.com'], days: config.mailDays,
    }),
  });
  const app = express();

  app.set('view engine', 'ejs');
  app.set('views', path.join(here, '..', 'views'));
  app.set('trust proxy', true);
  app.locals.formatEur = formatEur;
  app.locals.STATUS_LABELS = STATUS_LABELS;
  app.locals.KIND_LABELS = KIND_LABELS;
  app.locals.ROLE_LABELS = ROLE_LABELS;
  app.locals.fmtDate = (iso) => (iso ? iso.split('-').reverse().join('/') : '');
  app.locals.fmtKwh = (n) => (n == null ? '—' : `${Math.round(n * 1000) / 1000} kWh`);

  app.use(express.urlencoded({ extended: false }));
  // /api accepts meter photos as base64 inside JSON (from n8n)
  app.use('/api', express.json({ limit: '25mb' }));
  app.use(express.json({ limit: '1mb' }));
  app.get('/healthz', (req, res) => res.json({ ok: true }));
  // Public page required by Meta to publish the WhatsApp app (Cloudflare Access bypass on /privacy)
  app.get('/privacy', (req, res) => {
    const lang = pickLang(req.query.lang, req.get('accept-language'));
    res.render('privacy', { contact: config.adminEmail, lang });
  });

  // ---------- Public signed PDF links (no login: Cloudflare Access bypasses /api) ----------
  // Only gas bill PDFs, only with a valid unexpired signature. Meta fetches these to attach the PDF on WhatsApp.
  app.get('/api/pdf/:id/:exp/:sig/:name', (req, res) => {
    const id = Number(req.params.id);
    if (!pdfLinks.verify(id, req.params.exp, req.params.sig)) return res.status(404).json({ error: 'not found' });
    const bill = db.prepare(`SELECT pdf_path FROM bills WHERE id = ? AND utility = 'gas'`).get(id);
    if (!bill?.pdf_path) return res.status(404).json({ error: 'not found' });
    res.set('Cache-Control', 'private, no-store');
    res.type('application/pdf').sendFile(path.join(svc.filesDir, bill.pdf_path), { dotfiles: 'deny' });
  });

  // ---------- API for n8n (Bearer token, internal network) ----------
  const api = express.Router();
  api.use(auth.api);

  api.post('/endesa/fetch', async (req, res) => {
    const { link } = req.body ?? {};
    if (!link) throw new HttpError(400, 'Missing "link".');
    let pdf;
    try {
      pdf = await downloadBillPdf(link, config.endesaNie, { fetchImpl });
    } catch (e) {
      if (e instanceof EndesaError) throw new HttpError(422, e.message);
      throw e;
    }
    const parsed = parseEndesaBill(await pdfText(pdf));
    if (parsed.errors.length) {
      const pdfPath = svc.saveFile(pdf, 'pdf', 'bill-error');
      throw new HttpError(422, parsed.errors.join(' '), { pdf_path: pdfPath });
    }
    const { bill, superseded } = svc.createBill({ parsed, pdfBuffer: pdf, source: 'auto' });
    res.status(201).json({ ...svc.message(bill.id), superseded, total: formatEur(bill.total_cents), kwh_total: bill.kwh_total });
  });

  // n8n: new Endesa email (HTML body) -> always 200 with an outbox to send
  api.post('/endesa/email', async (req, res) => {
    res.json(await inbound.handleEndesaEmail({ html: req.body?.html ?? req.body?.textHtml ?? '' }));
  });

  // n8n: normalized incoming WhatsApp message (+ meter photo and vision reading) -> outbox
  api.post('/wa/inbound', upload.single('photo'), (req, res) => {
    const b = req.body ?? {};
    res.json(inbound.handleWhatsApp({
      from: b.from, type: b.type, text: b.text, button_id: b.button_id,
      reading: readingNum(b.reading), confidence: b.confidence,
      recipient: b.recipient, error: b.error,
      photoBuffer: req.file?.buffer ?? (b.photo_base64 ? Buffer.from(b.photo_base64, 'base64') : undefined),
      photoExt: imageExt(req.file?.mimetype ?? b.photo_mime),
    }));
  });

  api.get('/bills/open', (req, res) => {
    const bill = svc.openBill();
    if (!bill) return res.status(404).json({ error: 'No hay factura abierta.' });
    res.json({ ...svc.message(bill.id), kwh_total: bill.kwh_total });
  });

  api.post('/bills/:id/candidate', upload.single('photo'), (req, res) => {
    const reading = readingNum(req.body.reading);
    res.json(svc.addCandidate(Number(req.params.id), {
      reading,
      photoBuffer: req.file?.buffer,
      photoExt: imageExt(req.file?.mimetype),
      confidence: req.body.confidence,
      source: req.body.source || 'vision',
    }));
  });

  api.post('/bills/:id/confirm', (req, res) => {
    const b = req.body ?? {};
    res.json(svc.confirm(Number(req.params.id), {
      reading: readingNum(b.reading),
      neighborKwh: num(b.neighbor_kwh),
      source: b.source || 'typed',
      expectReading: readingNum(b.expect_reading),
      override: b.override === true || b.override === 'true',
    }));
  });

  api.post('/bills/:id/sent', (req, res) => res.json(svc.markSent(Number(req.params.id))));
  api.get('/bills/:id/message', (req, res) => res.json(svc.message(Number(req.params.id))));
  api.get('/people', (req, res) => res.json(svc.people()));
  app.use('/api', api);

  /** Per-request language helpers for views and flash messages. */
  function setLanguage(req, res, lang) {
    const t = makeT(lang);
    req.t = t;
    req.lang = lang;
    Object.assign(res.locals, {
      lang, t,
      formatEur: (c) => formatMoney(c, lang),
      fmtNum: (n, digits) => formatNumber(n, lang, digits),
      fmtKwh: (n) => (n == null ? '—' : `${formatNumber(n, lang)} kWh`),
      KIND_LABELS: Object.fromEntries(['fixed', 'variable', 'tax', 'unknown'].map((k) => [k, t(`kind.${k}`)])),
    });
  }

  // ---------- Web UI (Cloudflare Access) ----------
  const web = express.Router();
  web.use(auth.viewer);
  web.use((req, res, next) => {
    // Only Yann + the people registered in the app may view (defence in depth behind Access).
    const ppl = Object.values(svc.people());
    const emails = ppl.map((p) => p.email?.toLowerCase()).filter(Boolean);
    const role = ppl.find((p) => p.email?.toLowerCase() === req.user.email)?.role ?? null;
    // The neighbor only sees their own share, never the split inside our home (Marcela / Yann & Adriana).
    req.user.isNeighbor = !req.user.isAdmin && role === 'neighbor';
    req.user.role = req.user.isAdmin ? 'yann' : role;
    const nameOf = Object.fromEntries(ppl.map((p) => [p.role, p.name]));
    const names = {
      neighbor: nameOf.neighbor || 'Neighbor', marcela: nameOf.marcela || 'Marcela',
      adriana: nameOf.adriana || 'Adriana', yann: nameOf.yann || 'Yann',
    };
    // Admin preview: GET pages rendered exactly as the neighbor sees them (?view=neighbor)
    const preview = req.user.isAdmin && req.query.view === 'neighbor' && req.method === 'GET';
    const viewer = preview ? { ...req.user, isAdmin: false, isNeighbor: true, preview: true } : req.user;
    res.locals.user = viewer;
    res.locals.previewQs = preview ? '?view=neighbor' : '';
    // Language: the user's saved choice, else the browser's. In preview: the neighbor's choice (or ?lang=).
    const savedLang = (email) => (email ? db.prepare('SELECT lang FROM prefs WHERE email = ?').get(email)?.lang : null);
    const neighborEmail = ppl.find((p) => p.role === 'neighbor')?.email?.toLowerCase();
    const saved = preview
      ? (LANGS.includes(req.query.lang) ? req.query.lang : savedLang(neighborEmail) ?? savedLang(req.user.email))
      : savedLang(req.user.email);
    setLanguage(req, res, pickLang(saved, req.get('accept-language')));
    const t = req.t;
    res.locals.currentUrl = req.originalUrl;
    // Dev only: keep the impersonated user (?as=) on the language form
    res.locals.devAs = config.devUserEmail && req.query.as ? String(req.query.as) : '';
    if (!nameOf.neighbor) names.neighbor = t('role.neighbor');
    names.home = `${names.marcela}, ${names.adriana} ${req.lang === 'es' ? 'y' : 'and'} ${names.yann}`;
    res.locals.names = names;
    res.locals.STATUS_TEXT = Object.fromEntries(Object.keys(STATUS_LABELS).map((s) => [
      s, viewer.isNeighbor ? t(`nstatus.${s}`) : t(`status.${s}`, { neighbor: names.neighbor }),
    ]));
    if (req.user.isAdmin || !emails.length || emails.includes(req.user.email)) return next();
    res.status(403).send('Your email is not authorized.');
  });
  // The neighbor never sees anything about gas (only our apartment shares it), not even its PDF.
  web.use('/files', (req, res, next) => {
    if (!res.locals.user.isNeighbor) return next();
    const rel = decodeURIComponent(req.path).replace(/^\/+/, '');
    const gasFile = /^(gas-|energiaxxi-)/.test(path.posix.basename(rel)) ||
      db.prepare(`SELECT 1 FROM bills WHERE utility != 'luz' AND pdf_path = ?`).get(rel);
    if (gasFile) return res.status(404).send('Not found');
    next();
  });
  web.use('/files', express.static(svc.filesDir, { dotfiles: 'deny', index: false }));
  // Pure modules shared with the browser for the live preview
  web.post('/prefs/lang', (req, res) => {
    const lang = LANGS.includes(req.body.lang) ? req.body.lang : 'en';
    db.prepare(`INSERT INTO prefs (email, lang) VALUES (?, ?)
      ON CONFLICT(email) DO UPDATE SET lang = excluded.lang, updated_at = datetime('now')`).run(req.user.email, lang);
    const back = String(req.body.back || '/');
    res.redirect(back.startsWith('/') && !back.startsWith('//') ? back.replace(/([?&])msg=[^&]*&?/, '$1').replace(/[?&]$/, '') : '/');
  });

  web.get('/js/:mod.js', (req, res, next) => {
    if (!['splitLuz', 'money', 'parseReading', 'i18n'].includes(req.params.mod)) return next();
    res.type('application/javascript').sendFile(path.join(here, `${req.params.mod}.js`));
  });

  web.get('/', (req, res) => {
    res.render('index', { bills: svc.listBills({ neighborView: res.locals.user.isNeighbor }), msg: req.query.msg });
  });

  web.get('/bills/new', auth.admin, (req, res) => {
    res.render('new', { lastReading: svc.latestReadingForNew() });
  });

  // Step 1 of manual entry: upload PDF -> parsed fields (JSON, used by the form's JS)
  web.post('/bills/parse', auth.admin, upload.single('pdf'), async (req, res) => {
    if (!req.file) throw new HttpError(400, 'Upload the bill PDF.');
    let parsed;
    try {
      parsed = parseEndesaBill(await pdfText(req.file.buffer));
    } catch {
      parsed = parseEndesaBill('');
      parsed.errors = ['Could not read the PDF. Fill in the fields by hand.'];
    }
    const pdfPath = svc.saveFile(req.file.buffer, 'pdf', `bill-${parsed.invoiceNo ?? 'manual'}`);
    res.json({ parsed, pdf_path: pdfPath });
  });

  // Manual gas bill (when the email automation fails): PDF and/or typed fields; typed fields win.
  web.get('/bills/new-gas', auth.admin, (req, res) => {
    res.render('new-gas', { msg: req.query.msg });
  });

  web.post('/bills/gas', auth.admin, upload.single('pdf'), async (req, res) => {
    const b = req.body;
    let parsed = { items: [], warnings: [] };
    if (req.file) {
      try {
        parsed = parseGasBill(await pdfText(req.file.buffer));
      } catch {
        parsed = { items: [], warnings: [] };
      }
    }
    const typed = (v) => (v === undefined || String(v).trim() === '' ? undefined : String(v).trim());
    const totalCents = typed(b.total) !== undefined ? parseAmount(b.total) : parsed.totalCents;
    const final = {
      ...parsed,
      invoiceNo: typed(b.invoice_no) ?? parsed.invoiceNo,
      periodFrom: typed(b.period_from) ?? parsed.periodFrom,
      periodTo: typed(b.period_to) ?? parsed.periodTo,
      issuedAt: typed(b.issued_at) ?? parsed.issuedAt ?? null,
      kwhTotal: typed(b.kwh_total) !== undefined ? num(b.kwh_total) : parsed.kwhTotal,
      totalCents,
    };
    // Typed total different from the PDF lines: drop the lines rather than show lines that don't add up
    const sum = (final.items ?? []).reduce((s, i) => s + i.amountCents, 0);
    if (final.items?.length && Math.abs(sum - totalCents) > 1) final.items = [];
    if (final.periodFrom && final.periodTo && !final.days) {
      final.days = Math.round((Date.parse(final.periodTo) - Date.parse(final.periodFrom)) / 86400000);
    }
    const pdfPath = req.file ? svc.saveFile(req.file.buffer, 'pdf', `gas-${final.invoiceNo ?? 'manual'}`) : null;
    const { bill } = svc.createGasBill({ parsed: final, pdfPath, source: 'manual' });
    res.redirect(`/bills/${bill.id}`);
  });

  web.post('/bills', auth.admin, upload.single('photo'), (req, res) => {
    const b = req.body;
    const items = JSON.parse(b.items_json || '[]').map((i) => ({
      key: i.key || 'other', label: String(i.label), kind: i.kind,
      amountCents: typeof i.amountCents === 'number' ? i.amountCents : parseAmount(i.amount),
      ...(i.kwh != null ? { kwh: Number(i.kwh) } : {}),
    }));
    const parsed = {
      invoiceNo: b.invoice_no?.trim(), periodFrom: b.period_from, periodTo: b.period_to,
      days: Number(b.days) || null, issuedAt: b.issued_at || null,
      totalCents: parseAmount(b.total), kwhTotal: num(b.kwh_total), items,
    };
    const pdfPath = /^\d{4}-\d{2}\/[\w.-]+\.pdf$/.test(b.pdf_path || '') ? b.pdf_path : null;
    const { bill } = svc.createBill({ parsed, items, pdfPath, source: 'manual' });
    const reading = readingNum(b.reading);
    const neighborKwh = num(b.neighbor_kwh);
    // No reading yet -> the bill stays "awaiting_reading" and the WhatsApp flow can still complete it.
    if (reading != null || neighborKwh != null) {
      const photoPath = req.file ? svc.saveFile(req.file.buffer, imageExt(req.file.mimetype), `meter-${bill.invoice_no}`) : undefined;
      svc.confirm(bill.id, { reading: neighborKwh != null ? null : reading, neighborKwh, source: 'manual', override: true, photoPath });
    }
    res.redirect(`/bills/${bill.id}`);
  });

  web.get('/bills/:id', (req, res) => {
    const detail = svc.billDetail(Number(req.params.id));
    const locals = { ...detail, msg: req.query.msg, n8nConfigured: !!config.n8nSendWebhookUrl };
    if (detail.bill.utility === 'gas') {
      // Gas is ours only: to the neighbor (and in the "see as neighbor" preview) it does not exist.
      if (res.locals.user.isNeighbor) throw new HttpError(404, `Bill ${req.params.id} not found.`);
      return res.render('bill-gas', locals);
    }
    res.render('bill', locals);
  });

  web.post('/bills/:id/reading', auth.admin, upload.single('photo'), (req, res) => {
    const id = Number(req.params.id);
    const reading = readingNum(req.body.reading);
    const neighborKwh = num(req.body.neighbor_kwh);
    const photoPath = req.file ? svc.saveFile(req.file.buffer, imageExt(req.file.mimetype), 'meter') : undefined;
    svc.confirm(id, { reading: neighborKwh != null ? null : reading, neighborKwh, source: 'manual', override: true, photoPath });
    res.redirect(`/bills/${id}?msg=${encodeURIComponent(req.t('msg.splitRecalculated'))}`);
  });

  web.post('/bills/:id/send', auth.admin, async (req, res) => {
    const id = Number(req.params.id);
    const m = svc.message(id);
    if (!m.split_vars && !m.gas_vars) throw new HttpError(409, 'Calculate the split first.');
    const roles = req.body?.only === 'neighbor' ? ['neighbor'] : undefined;
    let msg;
    try {
      const outbox = inbound.splitOutbox(id, roles);
      if (!outbox.length) throw new HttpError(409, 'Nobody to send to: add a WhatsApp number in Admin → People.');
      await sendOutbox(outbox, { bill_id: id });
      svc.markSent(id, roles);
      const names = svc.message(id).recipients.filter((r) => !roles || roles.includes(r.role)).map((r) => r.name).join(', ');
      msg = req.t('msg.sentTo', { names });
    } catch (e) {
      if (!e.status || e instanceof HttpError) throw e; // only n8n failures become a message on the page
      msg = req.t('msg.n8nFailed', { status: e.status });
    }
    res.redirect(`/bills/${id}?msg=${encodeURIComponent(msg)}`);
  });

  web.post('/bills/:id/paid', auth.admin, (req, res) => {
    const payer = req.body.payer;
    if (!['neighbor', 'marcela'].includes(payer)) throw new HttpError(400, 'Invalid payer.');
    svc.togglePaid(Number(req.params.id), payer);
    res.redirect(req.get('referer')?.includes('/bills/') ? `/bills/${req.params.id}` : '/');
  });

  // ---------- Admin (Yann only) ----------
  const back = (res, url, msg) => res.redirect(`${url}${url.includes('?') ? '&' : '?'}msg=${encodeURIComponent(msg)}`);
  const list = (v) => (v === undefined ? [] : [].concat(v));

  web.get('/admin', auth.admin, (req, res) => {
    res.render('admin', {
      people: admin.listPeople(), seed: admin.currentSeed(), ROLES, msg: req.query.msg,
      mail: { configured: mailConfigured, status: mail.lastStatus(), recent: mail.recent(8), minutes: config.mailCheckMinutes, account: config.imapUser },
    });
  });

  web.post('/admin/mail-check', auth.admin, async (req, res) => {
    if (!mailConfigured) throw new HttpError(500, 'IMAP_USER / IMAP_PASSWORD are not configured.');
    const s = await mail.checkNow();
    const msg = s.ok
      ? req.t('msg.mailChecked', { seen: s.seen, handled: s.handled.length ? s.handled.map((h) => h.action).join(', ') : '0' })
      : req.t('msg.mailFailed', { error: s.error });
    back(res, '/admin', msg);
  });

  web.post('/admin/people', auth.admin, (req, res) => {
    admin.savePerson(req.body);
    back(res, '/admin', req.t('msg.saved', { name: req.body.name || req.t(`role.${req.body.role}`) }));
  });

  web.post('/admin/people/:role/delete', auth.admin, (req, res) => {
    admin.deletePerson(req.params.role);
    back(res, '/admin', req.t('msg.removed', { name: req.t(`role.${req.params.role}`) }));
  });

  web.post('/admin/seed', auth.admin, (req, res) => {
    const { recalculated, skippedSent } = admin.setSeed(readingNum(req.body.reading));
    const parts = [req.t('msg.seedSaved')];
    if (recalculated.length) parts.push(req.t('msg.recalculated', { list: recalculated.join(', ') }));
    if (skippedSent.length) parts.push(req.t('msg.skippedSent', { list: skippedSent.join(', ') }));
    back(res, '/admin', parts.join(' '));
  });

  web.get('/admin/backup', auth.admin, (req, res) => {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    res.attachment(`samac-bills-${stamp}.db`).type('application/vnd.sqlite3').send(admin.backup());
  });

  web.get('/bills/:id/edit', auth.admin, (req, res) => {
    res.render('bill-edit', { ...svc.billDetail(Number(req.params.id)), msg: req.query.msg });
  });

  web.post('/bills/:id/edit', auth.admin, (req, res) => {
    const id = Number(req.params.id);
    const b = req.body;
    const gas = svc.getBill(id).utility === 'gas';
    const labels = list(b.line_label);
    const kinds = list(b.line_kind);
    const amounts = list(b.line_amount);
    const keys = list(b.line_key);
    const items = labels
      .map((label, i) => ({ key: keys[i] || 'other', label: String(label).trim(), kind: gas ? 'gas' : kinds[i], raw: String(amounts[i] ?? '').trim() }))
      .filter((it) => it.label || it.raw) // blank rows are ignored
      .map(({ raw, ...it }) => ({ ...it, amountCents: parseAmount(raw) }));
    const { recalculated } = admin.updateBill(id, {
      invoice_no: b.invoice_no, period_from: b.period_from, period_to: b.period_to, days: Number(b.days) || null,
      issued_at: b.issued_at, total_cents: parseAmount(b.total), kwh_total: num(b.kwh_total), items,
    });
    back(res, `/bills/${id}`, recalculated ? req.t('msg.billSavedRecalc') : req.t('msg.billSaved'));
  });

  web.post('/bills/:id/delete', auth.admin, (req, res) => {
    const invoice = admin.deleteBill(Number(req.params.id));
    back(res, '/', req.t('msg.billDeleted', { invoice }));
  });

  web.post('/bills/:id/mark-sent', auth.admin, (req, res) => {
    svc.markSent(Number(req.params.id));
    back(res, `/bills/${req.params.id}`, req.t('msg.markedSent'));
  });

  app.use(express.static(path.join(here, '..', 'public'), { index: false }));
  app.use(web);

  // ---------- Errors ----------
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err instanceof HttpError ? err.status : err instanceof SyntaxError ? 400 : 500;
    if (status === 500) console.error(err);
    const body = { error: err.message, ...(err.extra ?? {}) };
    if (req.path.startsWith('/api') || req.accepts(['html', 'json']) === 'json') return res.status(status).json(body);
    if (!res.locals.t) setLanguage(req, res, pickLang(null, req.get('accept-language')));
    res.status(status).render('error', { status, message: err.message });
  });

  return { app, db, svc, admin, mail, mailConfigured };
}
