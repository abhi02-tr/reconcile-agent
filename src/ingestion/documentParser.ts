import path from 'node:path';
import { extractText } from 'unpdf';

const ALLOWED_EXTENSIONS = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.txt',
  '.json',
  '.csv',
]);

const IMAGE_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export interface ParsedDocument {
  rawPayload: string;
  parseMethod: 'pdf_text' | 'pdf_scanned_fallback' | 'vision_image' | 'plain_text';
  filename: string;
  mimeType: string;
}

export interface ImageEnvelope {
  kind: 'image';
  filename: string;
  mimeType: string;
  base64: string;
}

export function tryParseImageEnvelope(rawPayload: string): ImageEnvelope | null {
  if (!rawPayload.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(rawPayload) as Partial<ImageEnvelope>;
    if (parsed.kind === 'image' && typeof parsed.base64 === 'string' && parsed.mimeType) {
      return {
        kind: 'image',
        filename: parsed.filename ?? 'uploaded-image',
        mimeType: parsed.mimeType,
        base64: parsed.base64,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export async function parseUploadedDocument(params: {
  buffer: Buffer;
  filename: string;
  mimeType: string;
}): Promise<ParsedDocument> {
  const ext = path.extname(params.filename).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported file type "${ext || params.mimeType}". Allowed: ${[...ALLOWED_EXTENSIONS].join(', ')}`
    );
  }

  if (ext === '.txt' || ext === '.json' || ext === '.csv') {
    const text = params.buffer.toString('utf8').trim();
    if (!text) {
      throw new Error('Uploaded text file is empty');
    }
    return {
      rawPayload: text,
      parseMethod: 'plain_text',
      filename: params.filename,
      mimeType: params.mimeType,
    };
  }

  if (ext === '.pdf') {
    const { text } = await extractText(new Uint8Array(params.buffer), { mergePages: true });
    const cleaned = (text ?? '').trim();
    if (cleaned.length >= 20) {
      return {
        rawPayload: cleaned,
        parseMethod: 'pdf_text',
        filename: params.filename,
        mimeType: params.mimeType,
      };
    }

    // Scanned PDF with no selectable text layer
    return {
      rawPayload: `Scanned PDF uploaded: ${params.filename} (${params.buffer.byteLength} bytes). No selectable text layer found.`,
      parseMethod: 'pdf_scanned_fallback',
      filename: params.filename,
      mimeType: params.mimeType,
    };
  }

  // Image invoice (.png, .jpg, .jpeg, .webp) -> pass as base64 envelope for Vision LLM
  const resolvedMime = IMAGE_MIME_MAP[ext] ?? params.mimeType;
  const envelope: ImageEnvelope = {
    kind: 'image',
    filename: params.filename,
    mimeType: resolvedMime,
    base64: params.buffer.toString('base64'),
  };

  return {
    rawPayload: JSON.stringify(envelope),
    parseMethod: 'vision_image',
    filename: params.filename,
    mimeType: resolvedMime,
  };
}
