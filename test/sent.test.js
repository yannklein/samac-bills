import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { parseEndesaBill } from '../src/parseEndesaBill.js';

const sample = readFileSync(new URL('./fixtures/endesa_oct_2026_detalle.txt', import.meta.url), 'utf8');
const P = { yann: '33700000001', adriana: '34600000002', marcela: '34600000003' };
let dir, server, base, ctx;
const webhook = [];

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'samac-sent-'));
  ctx = createApp({
    dataDir: dir, publicUrl: 'https://bills.example', adminEmail: 'yann@example.com', apiToken: 't', endesaNie: '',
    devUserEmail: 'yann@example.com', cfTeamDomain: '', cfAud: '',
    n8nSendWebhookUrl: 'https://n8n.example/webhook/samac-send-split', n8nWebhookToken: 'h',
  }, {
    fetchImpl: async (url, opts) => {
      webhook.push(JSON.parse(opts.body));
      return new Response('{"ok":true}');
    },
  });
  const ins = ctx.db.prepare('INSERT INTO people (role, name, wa_phone, email) VALUES (?, ?, ?, ?)');
  ins.run('yann', 'Yann', P.yann, 'yann@example.com');
  ins.run('adriana', 'Adriana', P.adriana, null);
  ins.run('marcela', 'Marcela', P.marcela, null);
  ins.run('neighbor', 'David', P.yann, 'david@example.com'); // the mistake we want to see: David has Yann's number
  ctx.db.prepare(`INSERT INTO readings (bill_id, reading_kwh, source, status) VALUES (NULL, 37, 'seed', 'seed')`).run();
  await new Promise((r) => { server = ctx.app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server?.close(); rmSync(dir, { recursive: true, force: true }); });

const post = (url, data = {}) => fetch(`${base}${url}`, {
  method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data).toString(),
});

test('the bill shows who got the WhatsApp, and flags a shared number', async () => {
  const { bill } = ctx.svc.createBill({ parsed: parseEndesaBill(sample), source: 'auto' });
  ctx.svc.confirm(bill.id, { reading: 67, source: 'manual', override: true });

  let page = await (await fetch(`${base}/bills/${bill.id}`)).text();
  assert.match(page, /○ David \(…0001\) · not sent yet/);
  assert.match(page, /same number as Yann/);

  // Admin page warns too
  const admin = await (await fetch(`${base}/admin`)).text();
  assert.match(admin, /Same WhatsApp number as (Yann|David)/);

  // The WhatsApp flow marks it sent to everyone
  ctx.svc.markSent(bill.id);
  page = await (await fetch(`${base}/bills/${bill.id}`)).text();
  for (const name of ['Yann', 'Adriana', 'Marcela', 'David']) assert.match(page, new RegExp(`✓ ${name} \\(…\\d{4}\\) · sent \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC`));
  assert.equal(ctx.svc.getBill(bill.id).status, 'sent');
});

test('"Send only to David" sends his message alone; the bill is "sent" only once everyone got it', async () => {
  ctx.db.prepare(`UPDATE people SET wa_phone = '34699999999' WHERE role = 'neighbor'`).run(); // fixed
  const parsed = { ...parseEndesaBill(sample), invoiceNo: 'ONLY1', periodTo: '2026-12-01' };
  const { bill } = ctx.svc.createBill({ parsed, source: 'auto' });
  ctx.svc.confirm(bill.id, { neighborKwh: 30, source: 'manual', override: true });
  webhook.length = 0;

  const r = await post(`/bills/${bill.id}/send`, { only: 'neighbor' });
  assert.equal(r.status, 302);
  assert.match(decodeURIComponent(r.headers.get('location')), /Sent on WhatsApp to David/);
  assert.equal(webhook.length, 1);
  assert.deepEqual(webhook[0].outbox.map((m) => [m.body.to, m.body.template.name]), [['34699999999', 'samac_neighbor_split']]);
  assert.equal(ctx.svc.getBill(bill.id).status, 'ready', 'others did not get it yet');
  let page = await (await fetch(`${base}/bills/${bill.id}`)).text();
  assert.match(page, /✓ David/);
  assert.match(page, /○ Marcela/);

  // Full send completes it
  await post(`/bills/${bill.id}/send`);
  assert.equal(ctx.svc.getBill(bill.id).status, 'sent');
  assert.equal(webhook[1].outbox.length, 4);

  // Recalculating clears the "sent to" marks (amounts may have changed)
  ctx.svc.confirm(bill.id, { neighborKwh: 31, source: 'manual', override: true });
  page = await (await fetch(`${base}/bills/${bill.id}`)).text();
  assert.match(page, /○ David \(…9999\) · not sent yet/);
});

test('bills sent before recipients were recorded keep the old "Sent on" line', async () => {
  const parsed = { ...parseEndesaBill(sample), invoiceNo: 'OLD1', periodTo: '2027-01-01' };
  const { bill } = ctx.svc.createBill({ parsed, source: 'auto' });
  ctx.svc.confirm(bill.id, { neighborKwh: 30, source: 'manual', override: true });
  ctx.db.prepare(`UPDATE splits SET sent_at = '2026-12-06 21:10:11', sent_to = NULL WHERE bill_id = ?`).run(bill.id);
  const page = await (await fetch(`${base}/bills/${bill.id}`)).text();
  assert.match(page, /Sent on WhatsApp on 2026-12-06 21:10:11 UTC/);
  assert.doesNotMatch(page, /not sent yet/);
});
