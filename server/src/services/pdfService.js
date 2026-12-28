import fs from 'fs/promises';
import pdfParse from 'pdf-parse/lib/pdf-parse.js';

const MAX_TEXT_LENGTH = 50000;

// Heuristic: too little text per page, or mostly symbols, means extraction failed.
export function looksBroken(text, pages = 1) {
  const compact = text.replace(/\s/g, '');
  if (compact.length / Math.max(pages, 1) < 200) return true;
  const readable = compact.match(/[\p{L}\p{M}\p{N}.,;:()'"\-+=%]/gu)?.length || 0;
  return readable / compact.length < 0.85;
}

export const extractTextFromPDF = async (filePath) => {
  let data;
  try {
    data = await pdfParse(await fs.readFile(filePath));
  } catch (e) {
    console.warn('[PDF] parse failed:', e.message);
    return { text: '', truncated: false, needsVision: true };
  }
  const full = data.text || '';
  return {
    text: full.slice(0, MAX_TEXT_LENGTH),
    truncated: full.length > MAX_TEXT_LENGTH,
    needsVision: looksBroken(full, data.numpages),
  };
};
