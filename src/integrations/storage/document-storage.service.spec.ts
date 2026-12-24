import { DocumentStorageService } from './document-storage.service.js';
const file = (mimetype: string, buffer: Buffer) =>
  ({ mimetype, buffer, size: buffer.length }) as Express.Multer.File;
describe('private document ingress', () => {
  it('accepts files whose content signature matches the allowlist', () => {
    const storage = new DocumentStorageService();
    expect(() =>
      storage.validate(file('application/pdf', Buffer.from('%PDF-1.7 valid'))),
    ).not.toThrow();
    expect(() =>
      storage.validate(
        file('image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])),
      ),
    ).not.toThrow();
  });
  it('rejects spoofed MIME types', () => {
    expect(() =>
      new DocumentStorageService().validate(
        file('application/pdf', Buffer.from('not a pdf')),
      ),
    ).toThrow('Only valid JPG, PNG, WebP, HEIC, and PDF');
  });
});
describe('mobile document formats', () => {
  const storage = new DocumentStorageService();
  it('accepts HEIC and WebP by signature regardless of declared type', () => {
    const heic = Buffer.concat([
      Buffer.from([0, 0, 0, 24]),
      Buffer.from('ftypheic'),
      Buffer.alloc(16),
    ]);
    expect(storage.validate(file('application/octet-stream', heic))).toEqual({
      mimeType: 'image/heic',
      extension: 'heic',
    });
    const webp = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.alloc(4),
      Buffer.from('WEBP'),
    ]);
    expect(storage.validate(file('', webp)).mimeType).toBe('image/webp');
  });
  it('accepts JPEG by signature even with a wrong declared type', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    expect(storage.validate(file('image/png', jpeg)).mimeType).toBe(
      'image/jpeg',
    );
  });
});
