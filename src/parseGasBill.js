// Parse the text of an Energía XXI gas bill PDF (TUR gas).
// Pure function: text in, structured bill out. Never throws; problems go to `errors`.
// The gas bill is shared only inside our apartment (Marcela 1/3, Yann & Adriana 2/3), so the lines are
// informational: only the invoice number, the period and the total are needed for the split.
import { parseEsAmount, parseEsNumber, formatEur } from './money.js';

const RULES = [
  { re: /^T[ée]rmino Fijo/i, key: 'fixed' },
  { re: /^T[ée]rmino (de )?Energ[ií]a/i, key: 'energy' },
  { re: /^Alquiler/i, key: 'meter_rental' },
  { re: /^Imp(to|uesto)\.?\s*(HC|hidrocarburos)/i, key: 'hydrocarbon_tax' },
  { re: /^IVA/i, key: 'vat' },
];

const toIso = (dmy) => {
  const [d, m, y] = dmy.split('/');
  return `${y}-${m}-${d}`;
};

export function parseGasBill(text) {
  const errors = [];
  const lines = String(text).split(/\r?\n/).map((l) => l.trim());
  const find = (re) => {
    for (const l of lines) {
      const m = l.match(re);
      if (m) return m;
    }
    return null;
  };

  const isGas = lines.some((l) => /CONSUMO GAS|^GAS NATURAL$|Tipo de gas:/i.test(l));
  if (!isGas) errors.push('This does not look like a gas bill.');

  const invoiceNo = find(/^N[º°o]\s*de factura:\s*(\S+)/i)?.[1] ?? null;
  const period = find(/del (\d{2}\/\d{2}\/\d{4}) al (\d{2}\/\d{2}\/\d{4}) \((\d+) d[ií]as\)/i);
  const issued = find(/Fecha emisi[oó]n factura:\s*(\d{2}\/\d{2}\/\d{4})/i);
  const totalM = find(/^TOTAL IMPORTE FACTURA\s+(-?[\d.]+,\d{2})\s*€/i) ?? find(/^IMPORTE FACTURA:\s*(-?[\d.]+,\d{2})\s*€/i);
  const kwhM = find(/^Consumo Total\s+([\d.]+,\d+)\s*kWh/i);

  // Detail section: between "DETALLE DE LA FACTURA" and "TOTAL IMPORTE FACTURA"
  const start = lines.findIndex((l) => /^DETALLE DE LA FACTURA/i.test(l));
  const end = lines.findIndex((l, i) => i > start && /^TOTAL IMPORTE FACTURA/i.test(l));
  const items = [];
  if (start !== -1 && end !== -1) {
    for (const line of lines.slice(start + 1, end)) {
      if (/^Importe total/i.test(line)) continue; // subtotal before VAT
      const m = line.match(/^(.*?)\s+(-?[\d.]+,\d{2})\s*€$/);
      if (!m) continue;
      const label = m[1].trim();
      items.push({ key: RULES.find((r) => r.re.test(label))?.key ?? 'other', label, kind: 'gas', amountCents: parseEsAmount(m[2]) });
    }
  }

  const totalCents = totalM ? parseEsAmount(totalM[1]) : null;
  if (!invoiceNo) errors.push('Invoice number not found.');
  if (!period) errors.push('Billing period not found.');
  if (totalCents == null || !Number.isFinite(totalCents)) errors.push('Total not found.');
  // The lines are only shown for information: if they don't add up, keep the bill without them.
  const sum = items.reduce((s, i) => s + i.amountCents, 0);
  const linesOk = items.length > 0 && totalCents != null && Math.abs(sum - totalCents) <= 1;
  const warnings = [];
  if (items.length && !linesOk && totalCents != null) {
    warnings.push(`Bill lines don't add up to the total (${formatEur(sum)} ≠ ${formatEur(totalCents)}): lines not kept.`);
  }

  return {
    utility: 'gas',
    invoiceNo,
    periodFrom: period ? toIso(period[1]) : null,
    periodTo: period ? toIso(period[2]) : null,
    days: period ? Number(period[3]) : null,
    issuedAt: issued ? toIso(issued[1]) : null,
    totalCents,
    kwhTotal: kwhM ? parseEsNumber(kwhM[1]) : null,
    items: linesOk ? items : [],
    errors,
    warnings,
  };
}

/** Gas is split only inside our apartment: Marcela 1/3, Yann & Adriana the rest (always adds up to the total). */
export function splitGas(totalCents) {
  const marcelaCents = Math.sign(totalCents) * Math.round(Math.abs(totalCents) / 3);
  return { totalCents, marcelaCents, yannAdrianaCents: totalCents - marcelaCents };
}
