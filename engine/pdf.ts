/** Multi-size PDF builder with one JPEG diagram tile per page and searchable WinAnsi headings. */
export type PdfPaperSize = 'A4' | 'A3' | 'Letter';
export type PdfOrientation = 'landscape' | 'portrait';
export type PdfScale = 'fit' | '100' | '150';

export const PDF_PAPER_DIMENSIONS: Record<PdfPaperSize, { short: number; long: number }> = {
  A4: { short: 595, long: 842 },
  A3: { short: 842, long: 1191 },
  Letter: { short: 612, long: 792 },
};

export interface PdfDiagramMeta {
  projectName: string;
  diagramTitle: string;
  subtitle: string;
  footerNote: string;
  paperSize?: PdfPaperSize;
  orientation?: PdfOrientation;
  scale?: PdfScale;
  legend?: string;
}

export function pdfPageDimensions(meta: Pick<PdfDiagramMeta, 'paperSize' | 'orientation'>): { pageW: number; pageH: number } {
  const paper = PDF_PAPER_DIMENSIONS[meta.paperSize ?? 'A4'];
  const orientation = meta.orientation ?? 'landscape';
  return orientation === 'portrait'
    ? { pageW: paper.short, pageH: paper.long }
    : { pageW: paper.long, pageH: paper.short };
}

export function pdfTilingBounds(meta: Pick<PdfDiagramMeta, 'paperSize' | 'orientation' | 'scale'>): { maxWidth: number; maxHeight: number } {
  const { pageW, pageH } = pdfPageDimensions(meta);
  const scaleFactor = meta.scale === '150' ? 0.68 : meta.scale === '100' ? 1 : 1.35;
  return {
    maxWidth: Math.max(520, Math.round((pageW - 72) * 1.85 * scaleFactor)),
    maxHeight: Math.max(380, Math.round((pageH - 135) * 1.95 * scaleFactor)),
  };
}

export interface DiagramRaster {
  bytes: Uint8Array;
  width: number;
  height: number;
  /** Optional per-page description (e.g. rows and dates shown), printed under the subtitle. */
  label?: string;
}

export interface DiagramBox { x: number; y: number; width: number; height: number }

/** One printed page: the body window [bodyX, bodyX+bodyW) × [bodyY, bodyY+bodyH) plus the frozen strips. */
export interface DiagramPage {
  bodyX: number;
  bodyY: number;
  bodyW: number;
  bodyH: number;
  pageW: number;
  pageH: number;
  row: number;
  column: number;
}

export const MAX_PDF_PAGES = 240;

/**
 * Pages for a large diagram. The frozen left column (task names) and top strip (title and time scale)
 * are repeated on every page; the body is split in windows aligned to whole rows, and windows without
 * any content box are skipped so no page is printed without labels or data (A-42).
 */
export function diagramPages(width: number, height: number, options: {
  frozenLeft?: number; frozenTop?: number; rowHeight?: number; content?: DiagramBox[]; maxWidth?: number; maxHeight?: number;
  colBoundaries?: number[];
} = {}): { pages: DiagramPage[]; skipped: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('El diagrama tiene dimensiones inválidas.');
  }
  const left = Math.max(0, Math.min(options.frozenLeft ?? 0, width / 2));
  const top = Math.max(0, Math.min(options.frozenTop ?? 0, height / 2));
  const maxWidth = options.maxWidth ?? 1440;
  const maxHeight = options.maxHeight ?? 840;
  const bodyW = Math.max(200, maxWidth - left);
  let bodyH = Math.max(160, maxHeight - top);
  if (options.rowHeight && options.rowHeight > 0) bodyH = Math.max(options.rowHeight, Math.floor(bodyH / options.rowHeight) * options.rowHeight);

  // Build horizontal column spans snapped cleanly to whole table columns when boundaries are provided.
  const xRanges: Array<{ x: number; w: number }> = [];
  const validBounds = (options.colBoundaries ?? [])
    .filter((b) => Number.isFinite(b) && b > left && b <= width)
    .sort((a, b) => a - b);
  if (validBounds.length > 0 && validBounds[validBounds.length - 1]! < width) validBounds.push(width);
  if (validBounds.length > 0) {
    let cursor = left;
    while (cursor < width - 0.5) {
      const limit = cursor + bodyW;
      const candidates = validBounds.filter((b) => b > cursor && b <= limit);
      const next = candidates.length > 0
        ? candidates[candidates.length - 1]!
        : validBounds.find((b) => b > cursor) ?? width;
      xRanges.push({ x: cursor, w: Math.min(next, width) - cursor });
      cursor = next;
    }
  } else {
    const columns = Math.max(1, Math.ceil((width - left) / bodyW));
    for (let column = 0; column < columns; column++) {
      const bodyX = left + column * bodyW;
      xRanges.push({ x: bodyX, w: Math.min(bodyW, width - bodyX) });
    }
  }

  const rows = Math.max(1, Math.ceil((height - top) / bodyH));
  const pages: DiagramPage[] = [];
  let skipped = 0;
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < xRanges.length; column++) {
      const { x: bodyX, w } = xRanges[column]!;
      const bodyY = top + row * bodyH;
      const h = Math.min(bodyH, height - bodyY);
      const hasContent = !options.content || options.content.some((box) =>
        box.x < bodyX + w && box.x + box.width > bodyX && box.y < bodyY + h && box.y + box.height > bodyY);
      if (!hasContent) { skipped++; continue; }
      pages.push({ bodyX, bodyY, bodyW: w, bodyH: h, pageW: left + w, pageH: top + h, row, column });
    }
  }
  if (pages.length > MAX_PDF_PAGES) {
    throw new Error(`El diagrama necesitaría ${pages.length} páginas (máximo ${MAX_PDF_PAGES}). Elija una escala menor, exporte una imagen única o descargue el SVG.`);
  }
  return { pages, skipped };
}

export interface DiagramTile {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function diagramTiles(width: number, height: number): DiagramTile[] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('El diagrama tiene dimensiones inválidas.');
  }
  const maxWidth = 1440;
  const maxHeight = 840;
  const stepX = maxWidth - 100;
  const stepY = maxHeight - 80;
  const columns = Math.max(1, Math.ceil((width - maxWidth) / stepX) + 1);
  const rows = Math.max(1, Math.ceil((height - maxHeight) / stepY) + 1);
  if (columns * rows > 240) throw new Error('El diagrama supera 240 páginas. Elija una escala menor o descargue el SVG.');
  return Array.from({ length: columns * rows }, (_, index) => {
    const x = stepX * (index % columns);
    const y = stepY * Math.floor(index / columns);
    return { x, y, width: Math.min(maxWidth, width - x), height: Math.min(maxHeight, height - y) };
  });
}

function pdfString(text: string): string {
  const special: Record<string, number> = { '€': 128, '…': 133, '–': 150, '—': 151 };
  const clean = text.normalize('NFC').replaceAll('→', '->');
  return `<${Array.from(clean, (letter) => {
    const code = letter.charCodeAt(0);
    const byte = special[letter] ?? (code >= 32 && code <= 126 || code >= 160 && code <= 255 ? code : 32);
    return byte.toString(16).padStart(2, '0');
  }).join('')}>`;
}

function pageContent(raster: DiagramRaster, meta: PdfDiagramMeta, page: number, total: number): string {
  const { pageW, pageH } = pdfPageDimensions(meta);
  const margin = 36;
  const headerHeight = meta.legend ? 70 : 58;
  const footerHeight = 46;
  const usableW = pageW - margin * 2;
  const headerBottom = pageH - margin - headerHeight;
  const usableH = Math.max(120, headerBottom - (margin + footerHeight));
  const clipped = (text: string, limit: number) => text.length > limit ? text.slice(0, limit - 1) + '…' : text;
  const ratio = Math.min(usableW / raster.width, usableH / raster.height);
  const drawW = (raster.width * ratio).toFixed(2);
  const drawH = (raster.height * ratio).toFixed(2);
  const drawX = ((pageW - Number(drawW)) / 2).toFixed(2);
  const drawY = (margin + footerHeight + (usableH - Number(drawH)) / 2).toFixed(2);
  const titleY = pageH - margin - 20;
  const maxTitleChars = Math.max(48, Math.floor(usableW / 8.5));
  const maxSubChars = Math.max(70, Math.floor(usableW / 5));
  const legendLine = meta.legend
    ? `\n0 -12 Td /F1 8 Tf 0.25 0.30 0.38 rg ${pdfString(clipped(meta.legend, maxSubChars))} Tj`
    : '';
  return [
    `q 0.969 0.957 0.925 rg ${margin} ${headerBottom} ${usableW} ${headerHeight} re f Q`,
    `0.086 0.141 0.212 RG 1.2 w ${margin} ${headerBottom} m ${pageW - margin} ${headerBottom} l S`,
    `BT /F2 15 Tf 0.086 0.141 0.212 rg ${margin + 12} ${titleY} Td`,
    `${pdfString(clipped(`CHRONOS — ${meta.projectName}`, maxTitleChars))} Tj`,
    `0 -16 Td /F1 10 Tf 0.490 0.133 0.204 rg`,
    `${pdfString(clipped(meta.diagramTitle, maxSubChars))} Tj`,
    `0 -13 Td /F1 8.5 Tf 0.35 0.35 0.35 rg`,
    `${pdfString(clipped(raster.label ? `${meta.subtitle} · ${raster.label}` : meta.subtitle, maxSubChars))} Tj${legendLine} ET`,
    `q ${drawW} 0 0 ${drawH} ${drawX} ${drawY} cm /Im0 Do Q`,
    `BT /F1 8 Tf 0.42 0.42 0.42 rg ${margin} 40 Td`,
    `${pdfString(clipped(meta.footerNote, maxSubChars))} Tj ET`,
    `BT /F1 8 Tf 0.42 0.42 0.42 rg ${pageW - margin - 52} 40 Td ${pdfString(`${page}/${total}`)} Tj ET`,
  ].join('\n');
}

export function buildDiagramPdfFromJpeg(
  jpegBytes: Uint8Array,
  imgWidth: number,
  imgHeight: number,
  meta: PdfDiagramMeta,
): Uint8Array {
  return buildDiagramPdf([{ bytes: jpegBytes, width: imgWidth, height: imgHeight }], meta);
}

export function buildDiagramPdf(pages: DiagramRaster[], meta: PdfDiagramMeta): Uint8Array {
  if (!pages.length || pages.length > MAX_PDF_PAGES) throw new Error('Cantidad de páginas no admitida.');
  const encoder = new TextEncoder();
  const offsets = [0];
  const chunks: Uint8Array[] = [];
  let size = 0;
  const push = (part: string | Uint8Array) => {
    const bytes = typeof part === 'string' ? encoder.encode(part) : part;
    chunks.push(bytes);
    size += bytes.length;
  };
  const object = (id: number, ...parts: (string | Uint8Array)[]) => {
    offsets[id] = size;
    push(`${id} 0 obj\n`);
    for (const part of parts) push(part);
    push('\nendobj\n');
  };

  push('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Kids [${pages.map((_, i) => `${5 + i * 3} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  object(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  object(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const { pageW, pageH } = pdfPageDimensions(meta);
  pages.forEach((raster, index) => {
    const page = 5 + index * 3;
    object(page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << /Im0 ${page + 1} 0 R >> >> /Contents ${page + 2} 0 R >>`);
    object(page + 1, `<< /Type /XObject /Subtype /Image /Width ${raster.width} /Height ${raster.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${raster.bytes.length} >>\nstream\n`,
      raster.bytes, '\nendstream');
    const content = encoder.encode(pageContent(raster, meta, index + 1, pages.length));
    object(page + 2, `<< /Length ${content.length} >>\nstream\n`, content, '\nendstream');
  });

  const xref = size;
  push(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (const offset of offsets.slice(1)) push(`${String(offset).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const result = new Uint8Array(size);
  let cursor = 0;
  for (const chunk of chunks) {
    result.set(chunk, cursor);
    cursor += chunk.length;
  }
  return result;
}
