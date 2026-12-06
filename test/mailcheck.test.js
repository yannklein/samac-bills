import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { makeMailChecker } from '../src/mailcheck.js';
import { createApp } from '../src/app.js';

const quiet = { warn() {}, info() {}, error() {} };

function setup({ handle, fetchMessages }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'samac-mail-'));
  const db = openDb(dir);
  const sent = [];
  const mail = makeMailChecker({
    db, log: quiet, fetchMessages,
    inbound: { handleEndesaEmail: handle },
    sendOutbox: async (outbox) => { sent.push(...outbox); },
    noticeToYann: (text) => [{ notice: text }],
  });
  return { db, mail, sent, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const msg = (id, subject = 'Ya puedes descargar tu factura') => ({ messageId: id, subject, date: '2026-12-06T09:00:00.000Z', html: `<p>${id}</p>` });

test('each email is handled once; its WhatsApp outbox is sent', async () => {
  let calls = 0;
  const { mail, sent, cleanup } = setup({
    fetchMessages: async () => [msg('a'), msg('b')],
    handle: async ({ html }) => { calls++; return { action: html.includes('a') ? 'bill_created' : 'ignored_not_luz', bill_id: 1, outbox: html.includes('a') ? [{ to: 'yann' }] : [] }; },
  });
  let s = await mail.checkNow();
  assert.equal(s.ok, true);
  assert.equal(s.seen, 2);
  assert.deepEqual(s.handled.map((h) => h.action), ['bill_created', 'ignored_not_luz']);
  assert.deepEqual(sent, [{ to: 'yann' }]);
  s = await mail.checkNow();
  assert.equal(calls, 2, 'already handled emails are skipped');
  assert.equal(s.handled.length, 0);
  assert.equal(mail.recent().length, 2);
  cleanup();
});

test('failed downloads are retried 3 times, Yann is told only the first time', async () => {
  let calls = 0;
  const { mail, sent, cleanup } = setup({
    fetchMessages: async () => [msg('x')],
    handle: async () => { calls++; return { action: 'error', error: 'Endesa down', outbox: [{ notice: 'failed' }] }; },
  });
  for (let i = 0; i < 5; i++) await mail.checkNow();
  assert.equal(calls, 3);
  assert.equal(sent.length, 1);
  assert.equal(mail.recent()[0].attempts, 3);
  cleanup();
});

test('inbox unreachable: status shows the error, one alert after 3 failed checks, one "back to normal" notice', async () => {
  let fail = true;
  const { mail, sent, cleanup } = setup({
    fetchMessages: async () => { if (fail) throw new Error('Invalid credentials'); return []; },
    handle: async () => ({ action: 'duplicate', outbox: [] }),
  });
  await mail.checkNow();
  await mail.checkNow();
  assert.equal(sent.length, 0);
  assert.equal(mail.lastStatus().ok, false);
  assert.equal(mail.lastStatus().error, 'Invalid credentials');
  await mail.checkNow();
  await mail.checkNow();
  assert.equal(sent.length, 1, 'one alert, not one per check');
  assert.match(sent[0].notice, /Cannot read the iCloud inbox.*Invalid credentials/);
  fail = false;
  await mail.checkNow();
  assert.equal(sent.length, 2);
  assert.match(sent[1].notice, /can be read again/);
  assert.equal(mail.lastStatus().ok, true);
  cleanup();
});

test('checks never overlap', async () => {
  let running = 0;
  let max = 0;
  const { mail, cleanup } = setup({
    fetchMessages: async () => { running++; max = Math.max(max, running); await new Promise((r) => setTimeout(r, 20)); running--; return []; },
    handle: async () => ({ action: 'duplicate' }),
  });
  await Promise.all([mail.checkNow(), mail.checkNow(), mail.checkNow()]);
  assert.equal(max, 1);
  cleanup();
});

const realPdf = new URL('../fixtures/luz_oct_2026.pdf', import.meta.url);
const realEml = new URL('../fixtures/endesa_email_P26CON046489044.eml', import.meta.url);
test('end to end: Endesa email in the inbox -> bill in the app -> notice through n8n -> listed on Admin',
  { skip: !(existsSync(realPdf) && existsSync(realEml)) && 'local fixtures missing' }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'samac-mail-app-'));
    const raw = readFileSync(realEml, 'utf8');
    const webhookCalls = [];
    const fetchImpl = async (url, opts = {}) => {
      if (url === 'https://n8n.example/webhook/samac-send-split') {
        webhookCalls.push(JSON.parse(opts.body));
        assert.equal(opts.headers['X-Samac-Token'], 'hook-token');
        return new Response('{"ok":true}');
      }
      if (url.startsWith('https://click.')) return new Response('var encDocumento = "D"; var encFactura = "F";');
      if (url.includes('ajax-validacion')) return new Response('https://cdn.endesaclientes.com/f.pdf');
      return new Response(readFileSync(realPdf));
    };
    const ctx = createApp({
      dataDir: dir, publicUrl: 'https://bills.example', adminEmail: 'yann@example.com', apiToken: 't', endesaNie: 'Z0000000T',
      devUserEmail: 'yann@example.com', cfTeamDomain: '', cfAud: '', n8nSendWebhookUrl: 'https://n8n.example/webhook/samac-send-split',
      n8nWebhookToken: 'hook-token', mailCheckMinutes: 15, imapUser: 'yann@icloud.example',
    }, { fetchImpl, fetchMessages: async () => [{ messageId: '<m1@endesa>', subject: 'Ya puedes descargar tu factura. Ref. P26CON046489044', date: '2026-11-09T16:33:00.000Z', html: raw.slice(raw.indexOf('<')) }] });
    ctx.db.prepare(`INSERT INTO people (role, name, wa_phone, email) VALUES ('yann', 'Yann', '34600000001', 'yann@example.com')`).run();
    const server = await new Promise((r) => { const s = ctx.app.listen(0, () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const r = await fetch(`${base}/admin/mail-check`, { method: 'POST', redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.match(decodeURIComponent(r.headers.get('location')), /1 Endesa email\(s\), newly handled: bill_created/);
    assert.equal(ctx.svc.listBills().length, 1);
    assert.equal(webhookCalls.length, 1);
    assert.equal(webhookCalls[0].outbox[0].body.template.name, 'samac_notice');

    const page = await (await fetch(`${base}/admin`)).text();
    assert.match(page, /Bill created/);
    assert.match(page, /✓ OK · 1 Endesa email/);

    await fetch(`${base}/admin/mail-check`, { method: 'POST', redirect: 'manual' });
    assert.equal(ctx.svc.listBills().length, 1, 'no duplicate bill');
    assert.equal(webhookCalls.length, 1, 'no second notice');
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
