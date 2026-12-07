// Gas bills (Energía XXI): email -> PDF -> bill split 1/3 Marcela, 2/3 Yann & Adriana -> WhatsApp to the
// three of us. The neighbor must see no change at all: no message, nothing in their list, no page, no PDF.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { parseGasBill, splitGas } from '../src/parseGasBill.js';
import { parseEndesaBill } from '../src/parseEndesaBill.js';
import { extractDownloadLink } from '../src/endesa.js';
import { textPdf } from './helpers/textPdf.js';

const gasText = readFileSync(new URL('./fixtures/gas_dec_2026_detalle.txt', import.meta.url), 'utf8');
const luzText = readFileSync(new URL('./fixtures/endesa_oct_2026_detalle.txt', import.meta.url), 'utf8');
const GAS_PDF = textPdf(gasText);
const P = { yann: '34600000001', adriana: '34600000002', marcela: '34600000003', neighbor: '34600000004' };
const WEBHOOK = 'https://n8n.example/webhook/samac-send-split';
const GAS_LINK = 'https://click.digital.endesaclientes.com/?qs=gas';
// Same layout as the real Energía XXI email: the download button is an image with alt="Descargar factura"
const gasEmail = (id) => ({
  messageId: `<${id}@energiaxxi>`, from: 'factura@factura.energiaxxi.com', subject: 'Ya puedes descargar tu nueva factura',
  date: '2026-12-03T20:06:09.000Z',
  html: `<p>Tienes una nueva factura disponible.</p><p><img src="https://www.energiaxxi.com/static/iberia/img/nuevo-aviso/iconoGas.png" alt="Gas"></p><p>Del 13 de octubre al 24 de noviembre de 2026</p>
    <a href="${GAS_LINK}" class="buttoncontrast"><img src="botonFactura.png" alt="Descargar factura"></a>`,
});

let dir, server, base, ctx, inbox, webhook, validationHosts, luzBill;
before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'samac-gas-'));
  inbox = [];
  webhook = [];
  validationHosts = [];
  const fetchImpl = async (url, opts = {}) => {
    if (url === WEBHOOK) {
      webhook.push(JSON.parse(opts.body));
      return new Response('{"ok":true}');
    }
    if (url === GAS_LINK) {
      const r = new Response('var encDocumento = "D"; var encFactura = "F";');
      Object.defineProperty(r, 'url', { value: 'https://cloud.digital.energiaxxi.com/validacion-doc-aviso-mr-es?f=1' });
      return r;
    }
    if (url.endsWith('/ajax-validacion-doc-aviso')) {
      validationHosts.push(new URL(url).host);
      assert.equal(JSON.parse(decodeURIComponent(opts.body.replace(/^data=/, ''))).Documento, 'Z0000000T');
      return new Response('https://docs.energiaxxi.com/f.pdf');
    }
    if (url === 'https://docs.energiaxxi.com/f.pdf') return new Response(GAS_PDF);
    throw new Error(`unexpected fetch ${url}`);
  };
  ctx = createApp({
    dataDir: dir, publicUrl: 'https://bills.example', adminEmail: 'yann@example.com', apiToken: 't', endesaNie: 'Z0000000T',
    devUserEmail: 'yann@example.com', cfTeamDomain: '', cfAud: '', n8nSendWebhookUrl: WEBHOOK, n8nWebhookToken: 'h',
    mailCheckMinutes: 15, imapUser: 'yann@icloud.example',
  }, { fetchImpl, fetchMessages: async () => inbox });
  const ins = ctx.db.prepare('INSERT INTO people (role, name, wa_phone, email) VALUES (?, ?, ?, ?)');
  for (const [role, phone] of Object.entries(P)) ins.run(role, role === 'neighbor' ? 'David' : role[0].toUpperCase() + role.slice(1), phone, `${role}@example.com`);
  ctx.db.prepare(`INSERT INTO readings (bill_id, reading_kwh, source, status) VALUES (NULL, 1000, 'seed', 'seed')`).run();
  // An electricity bill waiting for David's meter photo when the gas bill arrives
  luzBill = ctx.svc.createBill({ parsed: parseEndesaBill(luzText), source: 'auto' }).bill;
  await new Promise((r) => { server = ctx.app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server?.closeAllConnections?.(); server?.close(); rmSync(dir, { recursive: true, force: true }); });

const get = (url, as) => fetch(`${base}${url}${as ? `${url.includes('?') ? '&' : '?'}as=${as}` : ''}`);
const form = (url, data) => fetch(`${base}${url}`, {
  method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data).toString(),
});
const noticeText = (m) => m.body.template.components[0].parameters[0].text;
const gasBills = () => ctx.svc.listBills().filter((b) => b.utility === 'gas');

test('parser: the Energía XXI bill gives invoice, period, total, kWh and lines adding up', () => {
  const p = parseGasBill(gasText);
  assert.deepEqual(p.errors, []);
  assert.equal(p.invoiceNo, 'S26CON000000001');
  assert.equal(p.periodFrom, '2026-10-13');
  assert.equal(p.periodTo, '2026-11-24');
  assert.equal(p.days, 43);
  assert.equal(p.issuedAt, '2026-11-28');
  assert.equal(p.totalCents, 5188);
  assert.equal(p.kwhTotal, 668);
  assert.deepEqual(p.items.map((i) => [i.key, i.amountCents]), [['fixed', 541], ['energy', 3509], ['meter_rental', 82], ['hydrocarbon_tax', 156], ['vat', 900]]);
  assert.deepEqual(parseGasBill(luzText).errors.slice(0, 1), ['This does not look like a gas bill.']);
});

test('split: Marcela 1/3, Yann & Adriana the rest, always adds up', () => {
  assert.deepEqual(splitGas(5188), { totalCents: 5188, marcelaCents: 1729, yannAdrianaCents: 3459 });
  for (const total of [1, 2, 3, 100, 5189, 99999]) {
    const s = splitGas(total);
    assert.equal(s.marcelaCents + s.yannAdrianaCents, total);
    assert.ok(Math.abs(s.marcelaCents - total / 3) <= 0.5);
  }
});

test('the download link is found on the image button of the gas email', () => {
  assert.equal(extractDownloadLink(gasEmail('x').html), GAS_LINK);
});

test('gas email -> bill -> WhatsApp to Yann, Adriana and Marcela; David sees exactly the same as before', async () => {
  const neighborPages = async () => Promise.all([
    get('/', 'neighbor@example.com').then((r) => r.text()),
    get(`/bills/${luzBill.id}`, 'neighbor@example.com').then((r) => r.text()),
    get('/?view=neighbor').then((r) => r.text()),
    get(`/bills/${luzBill.id}?view=neighbor`).then((r) => r.text()),
  ]);
  const before = await neighborPages();

  inbox.push(gasEmail('g1'));
  const r = await form('/admin/mail-check', {});
  assert.equal(r.status, 302);
  assert.match(decodeURIComponent(r.headers.get('location')), /newly handled: bill_created/);
  assert.deepEqual(validationHosts, ['cloud.digital.energiaxxi.com'], 'NIE sent to Energía XXI, not Endesa');

  const [gas] = gasBills();
  assert.equal(gas.invoice_no, 'S26CON000000001');
  assert.equal(gas.marcela_cents, 1729);
  assert.equal(gas.yann_adriana_cents, 3459);
  assert.equal(gas.status, 'sent', 'marked sent once WhatsApp accepted the messages');
  assert.ok(ctx.svc.getBill(gas.id).pdf_path);

  // WhatsApp: one message to each of the three of us, nothing to David
  assert.equal(webhook.length, 1);
  const outbox = webhook[0].outbox;
  assert.deepEqual(outbox.map((m) => m.body.to).sort(), [P.yann, P.adriana, P.marcela].sort());
  assert.ok(!JSON.stringify(webhook).includes(P.neighbor));
  for (const m of outbox) {
    assert.equal(m.body.template.name, 'samac_notice');
    assert.equal(noticeText(m), `🔥 Gas bill 13/10/2026 – 24/11/2026: €51.88 (668 kWh). Marcela pays €17.29 to Yann (1/3), Yann & Adriana €34.59 (2/3). Bill and PDF: https://bills.example/bills/${gas.id}`);
  }

  // The electricity flow is untouched: the open bill is still waiting for David's meter
  assert.equal(ctx.svc.getBill(luzBill.id).status, 'awaiting_reading');
  assert.equal(ctx.svc.openBill().id, luzBill.id);
  assert.equal(ctx.svc.latestBill().id, luzBill.id);

  // David: same pages byte for byte, the gas bill and its PDF do not exist for him
  assert.deepEqual(await neighborPages(), before);
  assert.equal((await get(`/bills/${gas.id}`, 'neighbor@example.com')).status, 404);
  assert.equal((await get(`/bills/${gas.id}?view=neighbor`)).status, 404);
  const pdf = ctx.svc.getBill(gas.id).pdf_path;
  assert.equal((await get(`/files/${pdf}`, 'neighbor@example.com')).status, 404);
  assert.equal((await get(`/files/${pdf}`, 'marcela@example.com')).status, 200);

  // The three of us see it
  const list = await (await get('/', 'marcela@example.com')).text();
  assert.match(list, /🔥/);
  const page = await (await get(`/bills/${gas.id}`, 'adriana@example.com')).text();
  assert.match(page, /Gas 13\/10\/2026 – 24\/11\/2026/);
  assert.match(page, /€17\.29/);
  assert.match(page, /€34\.59/);
  assert.match(page, /Término Energía Gas/);

  // Next check: same email, nothing new
  await form('/admin/mail-check', {});
  assert.equal(gasBills().length, 1);
  assert.equal(webhook.length, 1);
});

test('a meter photo still goes to the open electricity bill, even with a newer gas bill', async () => {
  const r = await fetch(`${base}/api/wa/inbound`, {
    method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: P.marcela, type: 'image', reading: 1100 }),
  });
  const out = await r.json();
  assert.equal(out.action, 'candidate');
  assert.equal(out.outbox[0].body.interactive.action.buttons[0].reply.id, `ok|${luzBill.id}|1100`);
});

test('resending a gas bill never reaches David; David cannot be marked as paying gas', async () => {
  const [gas] = gasBills();
  webhook.length = 0;
  let r = await form(`/bills/${gas.id}/send`, {});
  assert.equal(r.status, 302);
  assert.deepEqual(webhook[0].outbox.map((m) => m.body.to).sort(), [P.yann, P.adriana, P.marcela].sort());
  r = await form(`/bills/${gas.id}/send`, { only: 'neighbor' });
  assert.equal(r.status, 409);
  assert.equal(webhook.length, 1);
  assert.equal((await form(`/bills/${gas.id}/paid`, { payer: 'neighbor' })).status, 400);
  assert.equal((await form(`/bills/${gas.id}/paid`, { payer: 'marcela' })).status, 302);
});

test('a new previous meter reading leaves gas bills alone; editing a gas bill recalculates 1/3 - 2/3', async () => {
  const [gas] = gasBills();
  ctx.admin.setSeed(1001);
  assert.equal(ctx.svc.getBill(gas.id).status, 'sent');

  const r = await form(`/bills/${gas.id}/edit`, {
    invoice_no: gas.invoice_no, period_from: gas.period_from, period_to: gas.period_to, days: '43', issued_at: '2026-11-28',
    kwh_total: '668', total: '60.00', line_label: '', line_amount: '', line_key: 'other',
  });
  assert.equal(r.status, 302);
  const after = gasBills()[0];
  assert.equal(after.total_cents, 6000);
  assert.equal(after.marcela_cents, 2000);
  assert.equal(after.yann_adriana_cents, 4000);
  assert.equal(after.status, 'ready', 'amounts changed: to be sent again');
  assert.equal(after.paid_by, null, 'paid marks cleared');
  assert.equal((await get(`/bills/${gas.id}/edit`)).status, 200);
});

test('manual gas bill: from the PDF, typed fields win', async () => {
  const fd = new FormData();
  fd.append('pdf', new Blob([textPdf(gasText.replace('S26CON000000001', 'S26CON000000002'))], { type: 'application/pdf' }), 'gas.pdf');
  fd.append('total', '52,00');
  let r = await fetch(`${base}/bills/gas`, { method: 'POST', body: fd, redirect: 'manual' });
  assert.equal(r.status, 302);
  const bill = gasBills().find((b) => b.invoice_no === 'S26CON000000002');
  assert.equal(bill.total_cents, 5200);
  assert.equal(bill.marcela_cents, 1733);
  assert.equal(bill.status, 'ready', 'manual bills are sent from the bill page');
  assert.deepEqual(ctx.svc.getBill(bill.id).items, [], 'PDF lines dropped: they no longer add up to the typed total');

  r = await form('/bills/gas', { invoice_no: 'S26CON000000003', period_from: '2026-11-25', period_to: '2027-01-24', total: '30' });
  assert.equal(r.status, 302);
  assert.equal(gasBills().find((b) => b.invoice_no === 'S26CON000000003').days, 60);
  assert.equal((await get('/bills/new-gas')).status, 200);
  assert.equal((await get('/bills/new-gas', 'marcela@example.com')).status, 403);
});

test('Energía XXI emails that are not gas bills are ignored', async () => {
  webhook.length = 0;
  inbox.length = 0;
  inbox.push({ ...gasEmail('welcome'), html: '<p>Te damos la bienvenida a Energía XXI</p>' });
  const s = await ctx.mail.checkNow();
  assert.deepEqual(s.handled.map((h) => h.action), ['ignored_not_gas']);
  assert.equal(webhook.length, 0);
});

const realEml = new URL('../fixtures/energiaxxi_email_dec_2026.eml', import.meta.url);
test('real Energía XXI email: gas detected, download link found (local only)', { skip: !existsSync(realEml) && 'no .eml fixture' }, async () => {
  const { simpleParser } = await import('mailparser');
  const mail = await simpleParser(readFileSync(realEml));
  assert.equal(mail.from.value[0].address, 'factura@factura.energiaxxi.com');
  assert.match(extractDownloadLink(mail.html), /^https:\/\/click\.digital\.endesaclientes\.com\/\?qs=/);
  // Offline: the download fails, which proves the email got past the "is this a gas bill?" check
  const { makeInbound } = await import('../src/inbound.js');
  const { makeWhatsApp } = await import('../src/whatsapp.js');
  const inbound = makeInbound({
    svc: ctx.svc, wa: makeWhatsApp({ phoneNumberId: '1' }), publicUrl: 'https://bills.example', endesaNie: 'Z0000000T',
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const res = await inbound.handleBillEmail({ from: mail.from.value[0].address, html: mail.html });
  assert.equal(res.action, 'error');
  assert.match(res.error, /offline/);
  assert.match(res.outbox[0].body.template.components[0].parameters[0].text, /Could not process the gas bill.*\/bills\/new-gas/);
  assert.equal(res.outbox.length, 1, 'only Yann is told');
});
