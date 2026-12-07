// Gas with the dedicated WhatsApp template (WA_GAS_TEMPLATE set): the bill PDF is attached as the template's
// document header, through a signed, expiring public link that only works for gas PDFs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { makePdfLinks } from '../src/pdfLinks.js';
import { parseEndesaBill } from '../src/parseEndesaBill.js';
import { textPdf } from './helpers/textPdf.js';

const gasText = readFileSync(new URL('./fixtures/gas_dec_2026_detalle.txt', import.meta.url), 'utf8');
const luzText = readFileSync(new URL('./fixtures/endesa_oct_2026_detalle.txt', import.meta.url), 'utf8');
const GAS_PDF = textPdf(gasText);
const P = { yann: '34600000001', adriana: '34600000002', marcela: '34600000003', neighbor: '34600000004' };
const WEBHOOK = 'https://n8n.example/webhook/samac-send-split';
const GAS_LINK = 'https://click.digital.endesaclientes.com/?qs=gas';

let dir, server, base, ctx, webhook, inbox;
before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'samac-gastpl-'));
  webhook = [];
  inbox = [{
    messageId: '<g@energiaxxi>', from: 'factura@factura.energiaxxi.com', subject: 'Ya puedes descargar tu nueva factura', date: '2026-12-03T20:06:09.000Z',
    html: `<p>Tienes una nueva factura disponible.</p><img src="iconoGas.png" alt="Gas"><a href="${GAS_LINK}"><img alt="Descargar factura"></a>`,
  }];
  const fetchImpl = async (url, opts = {}) => {
    if (url === WEBHOOK) { webhook.push(JSON.parse(opts.body)); return new Response('{"ok":true}'); }
    if (url === GAS_LINK) {
      const r = new Response('var encDocumento = "D"; var encFactura = "F";');
      Object.defineProperty(r, 'url', { value: 'https://cloud.digital.energiaxxi.com/validacion-doc-aviso-mr-es?f=1' });
      return r;
    }
    if (url.endsWith('/ajax-validacion-doc-aviso')) return new Response('https://docs.energiaxxi.com/f.pdf');
    if (url === 'https://docs.energiaxxi.com/f.pdf') return new Response(GAS_PDF);
    throw new Error(`unexpected fetch ${url}`);
  };
  ctx = createApp({
    dataDir: dir, publicUrl: 'https://bills.example', adminEmail: 'yann@example.com', apiToken: 'secret-token', endesaNie: 'Z0000000T',
    devUserEmail: 'yann@example.com', cfTeamDomain: '', cfAud: '', n8nSendWebhookUrl: WEBHOOK, n8nWebhookToken: 'h',
    waTemplateLang: 'en', waGasTemplate: 'samac_gas_split', mailCheckMinutes: 15, imapUser: 'yann@icloud.example',
  }, { fetchImpl, fetchMessages: async () => inbox });
  const ins = ctx.db.prepare('INSERT INTO people (role, name, wa_phone, email) VALUES (?, ?, ?, ?)');
  for (const [role, phone] of Object.entries(P)) ins.run(role, role, phone, `${role}@example.com`);
  ctx.db.prepare(`INSERT INTO readings (bill_id, reading_kwh, source, status) VALUES (NULL, 1000, 'seed', 'seed')`).run();
  ctx.svc.createBill({ parsed: parseEndesaBill(luzText), pdfBuffer: Buffer.from('%PDF-1.4 luz'), source: 'auto' });
  await new Promise((r) => { server = ctx.app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server?.closeAllConnections?.(); server?.close(); rmSync(dir, { recursive: true, force: true }); });

/** The PDF link as the app put it in the message, made local (the test server stands in for bills.example). */
const local = (link) => link.replace('https://bills.example', base);

test('signed links: valid, tampered, expired, wrong secret', () => {
  let t = Date.parse('2026-12-07T12:00:00Z');
  const links = makePdfLinks({ secret: 's', publicUrl: 'https://x', days: 7, now: () => t });
  const [id, exp, sig, name] = links.link(5, 'gas-bill.pdf').replace('https://x/api/pdf/', '').split('/');
  assert.equal(name, 'gas-bill.pdf');
  assert.equal(links.verify(Number(id), exp, sig), true);
  assert.equal(links.verify(6, exp, sig), false, 'signature is bound to the bill');
  assert.equal(links.verify(Number(id), String(Number(exp) + 1), sig), false, 'expiry cannot be extended');
  assert.equal(makePdfLinks({ secret: 'other', now: () => t }).verify(Number(id), exp, sig), false);
  t += 8 * 86400000;
  assert.equal(links.verify(Number(id), exp, sig), false, 'expired after 7 days');
});

test('gas email -> samac_gas_split with the PDF attached, to the three of us only', async () => {
  const s = await ctx.mail.checkNow();
  assert.deepEqual(s.handled.map((h) => h.action), ['bill_created']);
  const gas = ctx.svc.listBills().find((b) => b.utility === 'gas');
  const outbox = webhook[0].outbox;
  assert.deepEqual(outbox.map((m) => m.body.to).sort(), [P.yann, P.adriana, P.marcela].sort());
  for (const m of outbox) {
    const tpl = m.body.template;
    assert.equal(tpl.name, 'samac_gas_split');
    assert.equal(tpl.language.code, 'en');
    const [header, body] = tpl.components;
    assert.equal(header.type, 'header');
    assert.equal(header.parameters[0].type, 'document');
    assert.equal(header.parameters[0].document.filename, 'Gas 13-10-2026 to 24-11-2026.pdf');
    assert.match(header.parameters[0].document.link, new RegExp(`^https://bills\\.example/api/pdf/${gas.id}/\\d+/[\\w-]+/gas-bill\\.pdf$`));
    assert.deepEqual(body.parameters.map((p) => p.text),
      ['S26CON000000001', '13/10/2026', '24/11/2026', '51.88', '668', '17.29', '34.59', `https://bills.example/bills/${gas.id}`]);
  }
  assert.equal(ctx.svc.getBill(gas.id).status, 'sent');

  // Meta can download the PDF without logging in...
  const link = outbox[0].body.template.components[0].parameters[0].document.link;
  const r = await fetch(local(link));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), GAS_PDF);
  // ...but only with the exact signed link
  assert.equal((await fetch(local(link.replace(/\/([\w-]+)\/gas-bill\.pdf$/, '/AAAA$1/gas-bill.pdf')))).status, 404);
  assert.equal((await fetch(`${base}/api/pdf/${gas.id}/9999999999/x/gas-bill.pdf`)).status, 404);
});

test('signed links never serve electricity PDFs', async () => {
  const luz = ctx.svc.listBills().find((b) => b.utility === 'luz');
  const links = makePdfLinks({ secret: 'secret-token', publicUrl: base });
  assert.equal((await fetch(links.link(luz.id))).status, 404);
});

test('a gas bill without a PDF falls back to the notice text', async () => {
  webhook.length = 0;
  const { bill } = ctx.svc.createGasBill({
    parsed: { invoiceNo: 'S26CON000000009', periodFrom: '2026-11-25', periodTo: '2027-01-24', totalCents: 3000, items: [] }, source: 'manual',
  });
  const r = await fetch(`${base}/bills/${bill.id}/send`, {
    method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '',
  });
  assert.equal(r.status, 302);
  assert.deepEqual(webhook[0].outbox.map((m) => m.body.template.name), ['samac_notice', 'samac_notice', 'samac_notice']);
});
