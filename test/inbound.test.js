import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { makeService } from '../src/service.js';
import { makeWhatsApp } from '../src/whatsapp.js';
import { makeInbound } from '../src/inbound.js';
import { parseEndesaBill } from '../src/parseEndesaBill.js';

const sample = readFileSync(new URL('./fixtures/endesa_oct_2026_detalle.txt', import.meta.url), 'utf8');
const realPdf = new URL('../fixtures/luz_oct_2026.pdf', import.meta.url);
const realEml = new URL('../fixtures/endesa_email_P26CON046489044.eml', import.meta.url);
const P = { yann: '34600000001', adriana: '34600000002', marcela: '34600000003', neighbor: '34600000004' };

let dir, db, svc, inbound;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'samac-in-'));
  db = openDb(dir);
  svc = makeService({ db, dataDir: dir, publicUrl: 'https://bills.example' });
  const fakeFetch = async (url) => {
    if (url.startsWith('https://click.')) return new Response('var encDocumento = "D"; var encFactura = "F";');
    if (url.includes('ajax-validacion')) return new Response('https://cdn.endesaclientes.com/f.pdf');
    return new Response(readFileSync(realPdf));
  };
  inbound = makeInbound({ svc, wa: makeWhatsApp({ phoneNumberId: '123' }), publicUrl: 'https://bills.example', endesaNie: 'Z0000000T', fetchImpl: fakeFetch });
  const ins = db.prepare('INSERT INTO people (role, name, wa_phone) VALUES (?, ?, ?)');
  for (const [role, phone] of Object.entries(P)) ins.run(role, role === 'neighbor' ? 'Pepe' : role, phone);
  db.prepare(`INSERT INTO readings (bill_id, reading_kwh, source, status) VALUES (NULL, 12345, 'seed', 'seed')`).run();
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

const newBill = () => svc.createBill({ parsed: parseEndesaBill(sample), source: 'auto' }).bill;
const types = (out) => out.outbox.map((m) => `${m.body.to}:${m.body.type}${m.body.template ? ':' + m.body.template.name : ''}`);
const textOf = (m) => m.body.text?.body ?? m.body.interactive?.body?.text ?? m.body.template?.components?.[0]?.parameters?.map((p) => p.text).join(' | ');

test('photo -> buttons -> Sí -> split to all 4, stale tap rejected', () => {
  const bill = newBill();
  let out = inbound.handleWhatsApp({ from: '+34 600 000 004', type: 'image', reading: 12445, photoBuffer: Buffer.from('jpg') });
  assert.deepEqual(types(out), [`${P.neighbor}:interactive`]);
  const btns = out.outbox[0].body.interactive.action.buttons;
  assert.equal(btns[0].reply.id, `ok|${bill.id}|12445`);
  assert.match(textOf(out.outbox[0]), /Previous: 12345 → consumption 100 kWh/);
  assert.equal(out.outbox[0].url, 'https://graph.facebook.com/v27.0/123/messages');

  out = inbound.handleWhatsApp({ from: P.neighbor, type: 'button', button_id: btns[0].reply.id });
  assert.equal(out.mark_sent_bill_id, bill.id);
  assert.deepEqual(types(out).sort(), [
    `${P.yann}:template:samac_split`, `${P.adriana}:template:samac_split`, `${P.marcela}:template:samac_split`,
    `${P.neighbor}:template:samac_neighbor_split`,
  ].sort());
  // The neighbor's message never contains the internal home split
  const toNeighbor = out.outbox.find((m) => m.body.to === P.neighbor);
  assert.equal(textOf(toNeighbor), `P26CON046489044 | 07/10/2026 | 01/11/2026 | 70.48 | 100 | 32.28 | https://bills.example/bills/${bill.id}`);
  assert.ok(!textOf(toNeighbor).includes('12.73') && !textOf(toNeighbor).includes('25.47'));
  assert.match(textOf(out.outbox[0]), /32\.28 \| 12\.73 \| 25\.47/);
  // Photo is kept as evidence on the confirmed reading
  assert.ok(svc.billDetail(bill.id).readings.find((r) => r.status === 'confirmed').photo_path);

  out = inbound.handleWhatsApp({ from: P.neighbor, type: 'button', button_id: btns[0].reply.id });
  assert.deepEqual(types(out), [`${P.neighbor}:text`]);
  assert.match(textOf(out.outbox[0]), /no longer valid/);
});

test('unreadable photo -> neighbor types the number -> split', () => {
  const bill = newBill();
  let out = inbound.handleWhatsApp({ from: P.neighbor, type: 'image', reading: null, photoBuffer: Buffer.from('jpg') });
  assert.match(textOf(out.outbox[0]), /could not read/i);
  out = inbound.handleWhatsApp({ from: P.neighbor, type: 'button', button_id: `no|${bill.id}` });
  assert.match(textOf(out.outbox[0]), /type the meter reading/);
  out = inbound.handleWhatsApp({ from: P.neighbor, type: 'text', text: '12.445' });
  assert.equal(out.action, 'split_sent');
  const r = svc.billDetail(bill.id).readings.find((x) => x.status === 'confirmed');
  assert.equal(r.reading_kwh, 12445);
  assert.ok(r.photo_path, 'unreadable photo still kept as evidence');
});

test('implausible reading -> neighbor thanked, Yann asked to review, then Yann overrides', () => {
  const bill = newBill();
  let out = inbound.handleWhatsApp({ from: P.neighbor, type: 'text', text: '13000' });
  assert.equal(out.action, 'needs_review');
  assert.deepEqual(types(out), [`${P.neighbor}:text`, `${P.yann}:template:samac_notice`]);
  assert.equal(svc.getBill(bill.id).status, 'awaiting_reading');

  out = inbound.handleWhatsApp({ from: P.yann, type: 'text', text: 'kwh 50' });
  assert.equal(out.action, 'split_sent');
  assert.equal(types(out)[0], `${P.yann}:text`);
  assert.match(textOf(out.outbox[0]), /Recalculated/);
  assert.equal(out.outbox.length, 5);
  assert.equal(svc.billDetail(bill.id).split.neighbor_kwh, 50);
});

test('a bare number from Yann is the neighbor reading (with the usual guards)', () => {
  const bill = newBill();
  let out = inbound.handleWhatsApp({ from: P.yann, type: 'text', text: '37.2' });
  assert.equal(out.action, 'rejected', 'below the previous reading 12345');
  assert.match(textOf(out.outbox[0]), /Negative/);
  out = inbound.handleWhatsApp({ from: P.yann, type: 'text', text: '12445' });
  assert.equal(out.action, 'split_sent');
  assert.equal(svc.billDetail(bill.id).split.neighbor_kwh, 100);
});

test('photo without open bill, other people ignored, help/estado for Yann', () => {
  let out = inbound.handleWhatsApp({ from: P.neighbor, type: 'image', reading: 1 });
  assert.deepEqual(types(out), [`${P.neighbor}:text`, `${P.yann}:template:samac_notice`]);
  assert.equal(inbound.handleWhatsApp({ from: P.marcela, type: 'text', text: 'see you at 8' }).outbox.length, 0, 'ordinary chat from Marcela is ignored');
  assert.match(textOf(inbound.handleWhatsApp({ from: P.marcela, type: 'image', reading: 1 }).outbox[0]), /No bill is waiting/);
  assert.equal(inbound.handleWhatsApp({ from: '34999999999', type: 'image', reading: 1 }).outbox.length, 0);
  assert.match(textOf(inbound.handleWhatsApp({ from: P.yann, type: 'text', text: 'hola' }).outbox[0]), /Commands/);
  newBill();
  assert.match(textOf(inbound.handleWhatsApp({ from: P.yann, type: 'text', text: 'status' }).outbox[0]), /awaiting_reading/);
});

test('data deletion request is acknowledged and forwarded to Yann', () => {
  const out = inbound.handleWhatsApp({ from: P.marcela, type: 'text', text: 'Hi, please delete my data' });
  assert.deepEqual(types(out), [`${P.marcela}:text`, `${P.yann}:template:samac_notice`]);
});

test('Marcela or Adriana can take the meter photo; overrides stay Yann-only', () => {
  const bill = newBill();
  // Marcela sends the photo: the confirmation buttons go to her
  let out = inbound.handleWhatsApp({ from: P.marcela, type: 'image', reading: 12445, photoBuffer: Buffer.from('jpg') });
  assert.deepEqual(types(out), [`${P.marcela}:interactive`]);
  out = inbound.handleWhatsApp({ from: P.marcela, type: 'button', button_id: out.outbox[0].body.interactive.action.buttons[0].reply.id });
  assert.equal(out.action, 'split_sent');
  assert.ok(svc.billDetail(bill.id).readings.find((r) => r.status === 'confirmed').photo_path, 'her photo is the evidence');

  // Adriana can type a bare reading, but not use Yann's correction commands
  const bill2 = svc.createBill({ parsed: { ...parseEndesaBill(sample), invoiceNo: 'B2', periodTo: '2026-12-01' }, source: 'auto' }).bill;
  assert.equal(inbound.handleWhatsApp({ from: P.adriana, type: 'text', text: 'kwh 50' }).action, 'ignored');
  out = inbound.handleWhatsApp({ from: P.adriana, type: 'text', text: '12.545' });
  assert.equal(out.action, 'split_sent');
  assert.equal(svc.billDetail(bill2.id).split.neighbor_kwh, 100);
});

test('delivery failures notify Yann, but never about Yann himself', () => {
  assert.deepEqual(types(inbound.handleWhatsApp({ type: 'status_failed', recipient: P.marcela, error: 'x' })), [`${P.yann}:template:samac_notice`]);
  assert.equal(inbound.handleWhatsApp({ type: 'status_failed', recipient: P.yann, error: 'x' }).outbox.length, 0);
});

test('template variables never contain newlines', () => {
  const wa = makeWhatsApp({ phoneNumberId: '1' });
  const m = wa.template('1', 'samac_notice', ['a\nb    c']);
  assert.equal(m.body.template.components[0].parameters[0].text, 'a b   c');
});

test('endesa email (neighbor sends photo mode) -> bill + template to neighbor + notice to Yann; duplicates and non-luz ignored',
  { skip: !(existsSync(realPdf) && existsSync(realEml)) && 'local fixtures missing' }, async () => {
    inbound = makeInbound({ svc, wa: makeWhatsApp({ phoneNumberId: '123' }), publicUrl: 'https://bills.example', endesaNie: 'Z0000000T', neighborSendsPhoto: true,
      fetchImpl: async (url) => (url.startsWith('https://click.') ? new Response('var encDocumento = "D"; var encFactura = "F";') : url.includes('ajax-validacion') ? new Response('https://cdn.endesaclientes.com/f.pdf') : new Response(readFileSync(realPdf))) });
    const raw = readFileSync(realEml, 'utf8');
    const html = raw.slice(raw.indexOf('<'));
    let out = await inbound.handleEndesaEmail({ html });
    assert.equal(out.action, 'bill_created', JSON.stringify(out));
    assert.deepEqual(types(out), [`${P.neighbor}:template:samac_request_reading`, `${P.yann}:template:samac_notice`]);
    assert.equal(textOf(out.outbox[0]), 'Pepe | 07/10/2026 | 01/11/2026');
    out = await inbound.handleEndesaEmail({ html });
    assert.equal(out.action, 'duplicate');
    assert.equal(out.outbox.length, 0);
    out = await inbound.handleEndesaEmail({ html: '<p>tu factura de gas</p>' });
    assert.equal(out.action, 'ignored_not_luz');
  });

test('default: one of us takes the photo -> Yann, Adriana and Marcela are told, not the neighbor',
  { skip: !(existsSync(realPdf) && existsSync(realEml)) && 'local fixtures missing' }, async () => {
    const raw = readFileSync(realEml, 'utf8');
    const out = await inbound.handleEndesaEmail({ html: raw.slice(raw.indexOf('<')) });
    assert.deepEqual(types(out), [P.yann, P.adriana, P.marcela].map((p) => `${p}:template:samac_notice`));
    assert.match(textOf(out.outbox[0]), /whoever is home, take a photo of Pepe's meter/);
  });

test('without a neighbor: Yann gets the request, relays the photo, split goes to 3 people',
  { skip: !(existsSync(realPdf) && existsSync(realEml)) && 'local fixtures missing' }, async () => {
    db.prepare(`DELETE FROM people WHERE role = 'neighbor'`).run();
    const raw = readFileSync(realEml, 'utf8');
    let out = await inbound.handleEndesaEmail({ html: raw.slice(raw.indexOf('<')) });
    assert.deepEqual(types(out), [P.yann, P.adriana, P.marcela].map((p) => `${p}:template:samac_notice`));
    assert.match(textOf(out.outbox[0]), /take a photo of the neighbor's meter/);
    out = inbound.handleWhatsApp({ from: P.yann, type: 'image', reading: 12445, photoBuffer: Buffer.from('jpg') });
    out = inbound.handleWhatsApp({ from: P.yann, type: 'button', button_id: out.outbox[0].body.interactive.action.buttons[0].reply.id });
    assert.equal(out.action, 'split_sent');
    assert.deepEqual(types(out).sort(), [P.yann, P.adriana, P.marcela].map((p) => `${p}:template:samac_split`).sort());
  });

test('endesa email with NIE rejected -> notice to Yann with manual link', async () => {
  const bad = makeInbound({
    svc, wa: makeWhatsApp({ phoneNumberId: '1' }), publicUrl: 'https://bills.example', endesaNie: 'Z0000000T',
    fetchImpl: async (url) => (url.includes('ajax') ? new Response('ERROR') : new Response('var encDocumento = "D"; var encFactura = "F";')),
  });
  const out = await bad.handleEndesaEmail({ html: 'factura de luz <a href="https://click.digital.endesaclientes.com/?qs=1">DESCARGAR FACTURA</a>' });
  assert.equal(out.action, 'error');
  assert.match(textOf(out.outbox[0]), /rejected the document.*bills\/new/);
  assert.match(out.error, /rejected the document/);
  db.prepare(`DELETE FROM people WHERE role = 'yann'`).run();
  const out2 = await bad.handleEndesaEmail({ html: 'factura de luz <a href="https://click.digital.endesaclientes.com/?qs=1">DESCARGAR FACTURA</a>' });
  assert.equal(out2.outbox.length, 0);
  assert.match(out2.error, /rejected the document/);
  assert.match(out2.warning, /seed script/);
});
