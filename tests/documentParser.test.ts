import { describe, expect, it } from 'vitest';
import {
  parseUploadedDocument,
  tryParseImageEnvelope,
} from '../src/ingestion/documentParser.js';

describe('documentParser', () => {
  it('parses plain text invoice files', async () => {
    const res = await parseUploadedDocument({
      buffer: Buffer.from('Vendor: Acme Cloud Services\nTotal: $750.00', 'utf8'),
      filename: 'invoice-101.txt',
      mimeType: 'text/plain',
    });

    expect(res.parseMethod).toBe('plain_text');
    expect(res.rawPayload).toContain('Acme Cloud Services');
    expect(res.filename).toBe('invoice-101.txt');
  });

  it('wraps image uploads into a vision envelope', async () => {
    const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const res = await parseUploadedDocument({
      buffer: fakePng,
      filename: 'receipt.png',
      mimeType: 'image/png',
    });

    expect(res.parseMethod).toBe('vision_image');
    const envelope = tryParseImageEnvelope(res.rawPayload);
    expect(envelope).not.toBeNull();
    expect(envelope?.mimeType).toBe('image/png');
    expect(envelope?.filename).toBe('receipt.png');
  });

  it('rejects unsupported file extensions', async () => {
    await expect(
      parseUploadedDocument({
        buffer: Buffer.from('MZ...'),
        filename: 'malware.exe',
        mimeType: 'application/octet-stream',
      })
    ).rejects.toThrow(/Unsupported file type/);
  });
});
