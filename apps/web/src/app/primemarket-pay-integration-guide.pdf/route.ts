/**
 * Downloadable integration guide PDF.
 *
 * Rendered on request from the same markdown source as the .md
 * download (docs/integration-guide.md, embedded by
 * scripts/generate-integration-guide.py), so the two never drift.
 * A binary PDF cannot ride the GitHub snapshot push, hence the route.
 */
import { INTEGRATION_GUIDE_MD } from "@/lib/integration-guide-content";

export const dynamic = "force-static";

type Line = { text: string; font: "H" | "B" | "C"; size: number; color: string; gap: number };

const GREEN = "0.02 0.18 0.13";
const RED = "0.85 0.18 0.13";
const INK = "0.05 0.07 0.06";

function wrap(text: string, max: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if (cur && cur.length + 1 + w.length > max) {
      lines.push(cur);
      cur = w;
    } else {
      cur = cur ? `${cur} ${w}` : w;
    }
    while (cur.length > max) {
      lines.push(cur.slice(0, max));
      cur = cur.slice(max);
    }
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [""];
}

function clean(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/₵/g, "GHS ")
    .replace(/[^\x20-\x7E]/g, "-");
}

function toLines(md: string): Line[] {
  const out: Line[] = [];
  let inCode = false;
  for (const raw of md.split("\n")) {
    if (raw.startsWith("```")) {
      inCode = !inCode;
      out.push({ text: "", font: "C", size: 8, color: INK, gap: 6 });
      continue;
    }
    if (inCode) {
      for (const part of wrap(clean(raw) || " ", 104)) {
        out.push({ text: part, font: "C", size: 8, color: INK, gap: 0 });
      }
      continue;
    }
    const h = raw.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      const level = h[1].length;
      const text = clean(h[2]);
      out.push({
        text,
        font: "B",
        size: level === 1 ? 24 : level === 2 ? 16 : 13,
        color: text.includes("First-time payment OTP") ? RED : GREEN,
        gap: level === 1 ? 10 : 16,
      });
      continue;
    }
    if (raw.startsWith("|")) {
      if (/^\|[\s:|-]+\|$/.test(raw)) continue;
      const cells = raw.trim().replace(/^\||\|$/g, "").split("|").map((c) => clean(c.trim()));
      for (const part of wrap(cells.join("  |  "), 96)) {
        out.push({ text: part, font: "H", size: 9.5, color: INK, gap: 0 });
      }
      continue;
    }
    if (!raw.trim()) {
      out.push({ text: "", font: "H", size: 10, color: INK, gap: 6 });
      continue;
    }
    const text = clean(raw.replace(/^>\s?/, "").replace(/^[-*]\s+/, "- "));
    for (const part of wrap(text, 96)) {
      out.push({ text: part, font: "H", size: 10.5, color: INK, gap: 0 });
    }
  }
  return out;
}

function esc(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function buildPdf(md: string): Buffer {
  const lines = toLines(md);
  const pages: string[] = [];
  let ops: string[] = [];
  let y = 790;
  const newPage = () => {
    pages.push(ops.join("\n"));
    ops = [];
    y = 790;
  };
  // Cover band
  ops.push(`${GREEN} rg 40 690 515 105 re f`);
  ops.push(`1 1 1 rg BT /B 26 Tf 60 748 Td (PrimeMarket Pay) Tj ET`);
  ops.push(`0.42 0.91 0.65 rg BT /H 12 Tf 60 724 Td (Integration Guide - API v1) Tj ET`);
  ops.push(`${RED} rg 60 706 44 4 re f`);
  y = 665;
  for (const line of lines) {
    const leading = line.size * 1.45;
    if (y - leading - line.gap < 55) newPage();
    y -= line.gap;
    if (line.text) {
      ops.push(
        `${line.color} rg BT /${line.font} ${line.size} Tf 45 ${y.toFixed(1)} Td (${esc(line.text)}) Tj ET`,
      );
    }
    y -= leading;
  }
  pages.push(ops.join("\n"));

  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  add("<< /Type /Catalog /Pages 2 0 R >>");
  const pageIds = pages.map((_, i) => 6 + i * 2);
  add(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`);
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>");
  pages.forEach((content, i) => {
    const footer = `0.36 0.42 0.38 rg BT /H 8 Tf 45 32 Td (PrimeMarket Pay - Integration Guide - page ${i + 1} of ${pages.length}) Tj ET`;
    const stream = `${content}\n${footer}`;
    add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /H 3 0 R /B 4 0 R /C 5 0 R >> >> /Contents ${7 + i * 2} 0 R >>`,
    );
    add(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, "latin1");
}

export function GET() {
  const pdf = buildPdf(INTEGRATION_GUIDE_MD);
  return new Response(new Uint8Array(pdf), {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": 'attachment; filename="primemarket-pay-integration-guide.pdf"',
      "content-length": String(pdf.length),
    },
  });
}
