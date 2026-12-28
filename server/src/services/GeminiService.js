import { GoogleGenAI } from '@google/genai';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const IDLE_MS = 60_000;      // no chunk for this long = hung
const TOTAL_MS = 5 * 60_000; // hard cap per attempt

const fail = (message, extra) => Object.assign(new Error(message), extra);

export async function uploadPdf(path) {
  const file = await ai.files.upload({
    file: path,
    config: { mimeType: 'application/pdf', abortSignal: AbortSignal.timeout(60_000) },
  });
  return file.uri; // Gemini deletes uploaded files after 48 hours
}

// No retries here: BullMQ is the single retry layer.
export async function streamSummary({ system, user, fileUri }, onChunk) {
  const controller = new AbortController();
  const total = setTimeout(() => controller.abort(), TOTAL_MS);
  let idle;
  const arm = () => {
    clearTimeout(idle);
    idle = setTimeout(() => controller.abort(), IDLE_MS);
  };

  try {
    arm();
    const parts = [{ text: user }];
    if (fileUri) {
      parts.unshift({ fileData: { fileUri, mimeType: 'application/pdf' } });
      parts.push({ text: 'The study material is the attached PDF. Read its scanned text, diagrams and images too.' });
    }
    const stream = await ai.models.generateContentStream({
      model: MODEL,
      contents: [{ role: 'user', parts }],
      config: { systemInstruction: system, maxOutputTokens: 20000, abortSignal: controller.signal },
    });

    let text = '';
    let finish;
    for await (const chunk of stream) {
      arm();
      finish = chunk.candidates?.[0]?.finishReason ?? finish;
      if (chunk.text) {
        text += chunk.text;
        await onChunk(chunk.text);
      }
    }
    if (!finish) throw fail('Gemini stream ended early', { status: 502 });
    if (!['STOP', 'MAX_TOKENS'].includes(finish)) throw fail(`Gemini stopped: ${finish}`, { permanent: true });
    if (!text.trim()) throw fail('Gemini returned no text', { status: 502 });
    return text;
  } catch (err) {
    if (controller.signal.aborted) throw fail('Gemini timeout', { status: 504 });
    throw err;
  } finally {
    clearTimeout(idle);
    clearTimeout(total);
  }
}
