// Parse the text of an Endesa electricity bill PDF ("DETALLE DE LA FACTURA").
// Pure function: text in, structured bill out. Never throws; problems go to `errors`.
import { parseEsAmount, parseEsNumber, formatEur } from './money.js';

// Split kinds:
//   fixed    -> shared 50/50
//   variable -> shared by kWh consumed
//   tax      -> shared by the ratio of each side's pre-tax subtotal
//   unknown  -> must be classified by hand before splitting
const RULES = [
  { re: /^Pot\./i, key: 'power', kind: 'fixed' },
  { re: /^Facturaci[oó]n del Consumo/i, key: 'energy', kind: 'variable' },
  { re: /^Descuento/i, key: 'discount', kind: 'variable' },
  { re: /Bono Social/i, key: 'bono_social', kind: 'fixed' },
  { re: /^Alquiler del contador/i, key: 'meter_rental', kind: 'fixed' },
  { re: /^Impuesto (de )?electricidad/i, key: 'electricity_tax', kind: 'tax' },
  { re: /^IVA/i, key: 'vat', kind: 'tax' },
];

// Endesa can add a separate services invoice ("DETALLE DE LA FACTURA DE SERVICIOS",
// e.g. the "Protección Luz 360" maintenance contract) after the electricity TOTAL.
// Its lines (VAT line included) are split 50/50, like the meter rental, outside the
// electricity tax ratio; "Total importe a pagar" is then the amount actually charged.
const SERVICE = { key: 'service', kind: 'fixed' };
const SERVICES_START = /^DETALLE DE LA FACTURA DE SERVICIOS/i;
const SERVICES_TOTAL = /^TOTAL IMPORTE FACTURA\s+(-?[\d.]+,\d{2})\s*€/i;
const GRAND_TOTAL = /^Total importe a pagar\s+(-?[\d.]+,\d{2})\s*€/i;

export const KIND_LABELS = {
  fixed: 'Fixed (50/50)',
  variable: 'Variable (by kWh)',
  tax: 'Tax (by ratio)',
  unknown: 'Unclassified',
};

const toIso = (dmy) => {
  const [d, m, y] = dmy.split('/');
  return `${y}-${m}-${d}`;
};

export function parseEndesaBill(text) {
  const errors = [];
  const lines = String(text).split(/\r?\n/).map((l) => l.trim());

  const find = (re) => {
    for (const l of lines) {
      const m = l.match(re);
      if (m) return m;
    }
    return null;
  };

  const invoiceNo = find(/^N[º°o]\s*factura:\s*(\S+)/i)?.[1] ?? null;
  const period = find(/del (\d{2}\/\d{2}\/\d{4}) a (\d{2}\/\d{2}\/\d{4}) \((\d+) d[ií]as\)/i);
  const issued = find(/Fecha emisi[oó]n factura:\s*(\d{2}\/\d{2}\/\d{4})/i);
  const totalM = find(/^TOTAL\s+(-?[\d.]+,\d{2})\s*€/);

  // Detail section: between "DETALLE DE LA FACTURA" and "TOTAL x €"
  const start = lines.findIndex((l) => /^DETALLE DE LA FACTURA/i.test(l));
  const end = lines.findIndex((l, i) => i > start && /^TOTAL\s+-?[\d.]+,\d{2}\s*€/.test(l));
  const items = [];
  if (start === -1 || end === -1) {
    errors.push('Could not find the "DETALLE DE LA FACTURA" / TOTAL section. Is this an Endesa electricity bill?');
  } else {
    for (const line of lines.slice(start + 1, end)) {
      // Category headers look like "Potencia 21,44 €......" -> skip
      if (/^[^.]*?-?[\d.]+,\d{2}\s*€\.{3,}$/.test(line)) continue;
      // Detail lines look like "label ......... 10,72 €"
      const m = line.match(/^(.*?)\s*\.{3,}\s*(-?[\d.]+,\d{2})\s*€$/);
      if (!m) continue;
      const label = m[1].trim();
      const amountCents = parseEsAmount(m[2]);
      const rule = RULES.find((r) => r.re.test(label));
      const item = { key: rule?.key ?? 'other', label, kind: rule?.kind ?? 'unknown', amountCents };
      if (item.key === 'energy') {
        const kwh = label.match(/([\d.]+,\d+)\s*kWh/i);
        item.kwh = kwh ? parseEsNumber(kwh[1]) : null;
      }
      if (!rule) errors.push(`Unknown line, classify it by hand: "${label}" (${formatEur(amountCents)})`);
      items.push(item);
    }
  }

  // Services invoice, if any: "label 2,18 €" lines, each optionally followed by "Periodo: ...".
  const grandTotalCents = (() => {
    const g = find(GRAND_TOTAL);
    return g ? parseEsAmount(g[1]) : null;
  })();
  const svcStart = lines.findIndex((l) => SERVICES_START.test(l));
  if (svcStart !== -1) {
    const svcEnd = lines.findIndex((l, i) => i > svcStart && SERVICES_TOTAL.test(l));
    const block = lines.slice(svcStart + 1, svcEnd === -1 ? undefined : svcEnd);
    const services = [];
    block.forEach((line, i) => {
      const m = line.match(/^(.+?)\s+(-?[\d.]+,\d{2})\s*€$/);
      if (!m || /^(N[º°o]|Fecha|Cliente|NIF|Direcci|Emisor)/i.test(m[1])) return;
      const period = block[i + 1]?.match(/^Periodo:\s*(.+)$/i)?.[1];
      const label = /^IVA/i.test(m[1]) ? `${m[1].trim()} (servicios)` : m[1].trim();
      services.push({ ...SERVICE, label: period ? `${label} (${period})` : label, amountCents: parseEsAmount(m[2]) });
    });
    if (!services.length) errors.push('Found a services invoice but could not read its lines: enter them by hand.');
    if (svcEnd !== -1 && services.length) {
      const svcTotal = parseEsAmount(lines[svcEnd].match(SERVICES_TOTAL)[1]);
      const sum = services.reduce((t, i) => t + i.amountCents, 0);
      if (Math.abs(sum - svcTotal) > 1) {
        errors.push(`Services lines don't add up to the services total: ${formatEur(sum)} ≠ ${formatEur(svcTotal)}.`);
      }
    }
    items.push(...services);
  }

  const energyKwh = items.filter((i) => i.key === 'energy').reduce((s, i) => s + (i.kwh ?? 0), 0);
  const consumoTotal = find(/^Consumo Total\s+([\d.]+,\d+)\s*kWh/i);
  const kwhTotal = energyKwh > 0
    ? Math.round(energyKwh * 1000) / 1000
    : consumoTotal ? parseEsNumber(consumoTotal[1]) : null;

  const serviceCents = items.filter((i) => i.key === 'service').reduce((s, i) => s + i.amountCents, 0);
  const totalCents = grandTotalCents ?? (totalM ? parseEsAmount(totalM[1]) + serviceCents : null);
  if (!invoiceNo) errors.push('Invoice number not found.');
  if (!period) errors.push('Billing period not found.');
  if (totalCents == null) errors.push('TOTAL not found.');
  if (!kwhTotal) errors.push('Total consumption (kWh) not found.');
  if (totalCents != null && items.length) {
    const sum = items.reduce((s, i) => s + i.amountCents, 0);
    if (Math.abs(sum - totalCents) > 1) {
      errors.push(`Lines don't add up to the total: ${formatEur(sum)} ≠ ${formatEur(totalCents)}.`);
    }
  }

  return {
    utility: 'luz',
    invoiceNo,
    periodFrom: period ? toIso(period[1]) : null,
    periodTo: period ? toIso(period[2]) : null,
    days: period ? Number(period[3]) : null,
    issuedAt: issued ? toIso(issued[1]) : null,
    totalCents,
    kwhTotal,
    items,
    errors,
  };
}
