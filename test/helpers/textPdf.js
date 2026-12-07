// Minimal one-page PDF with one text line per input line (for tests that need a parseable bill PDF
// without the real, private one). WinAnsi encoding covers the Spanish accents and "€".
const WIN = { '€': 0x80, 'º': 0xba, 'ª': 0xaa };

function encodeLine(line) {
  const bytes = [];
  for (const ch of line) {
    const code = WIN[ch] ?? ch.charCodeAt(0);
    if (code > 255) continue;
    if (ch === '(' || ch === ')' || ch === '\\') bytes.push(0x5c);
    bytes.push(code);
  }
  return Buffer.from(bytes);
}

export function textPdf(text) {
  const lines = String(text).split('\n');
  const parts = [Buffer.from('BT /F1 9 Tf 11 TL 30 820 Td\n')];
  for (const l of lines) parts.push(Buffer.from('('), encodeLine(l), Buffer.from(") '\n"));
  parts.push(Buffer.from('ET\n'));
  const stream = Buffer.concat(parts);
  const objs = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>'),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'),
    Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`), stream, Buffer.from('\nendstream')]),
  ];
  const out = [Buffer.from('%PDF-1.4\n')];
  const offsets = [];
  let pos = out[0].length;
  objs.forEach((o, i) => {
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from('\nendobj\n')]);
    offsets.push(pos);
    pos += chunk.length;
    out.push(chunk);
  });
  const xref = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
  out.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`));
  return Buffer.concat(out);
}
