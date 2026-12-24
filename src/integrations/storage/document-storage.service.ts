import {
  Injectable,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';

export type DetectedDocumentFormat = { mimeType: string; extension: string };

const HEIC_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
  'mif1',
  'mif2',
  'msf1',
]);

/**
 * Detect the real format from file content, never the client-declared MIME
 * type. Mobile browsers routinely send HEIC/WebP photos, an empty type, or
 * application/octet-stream for perfectly valid documents; trusting the
 * declared type rejected those uploads (415) while the UI showed the file
 * as selected, so vendors were stuck on "proof of address required".
 */
export function detectDocumentFormat(
  value: Buffer,
): DetectedDocumentFormat | null {
  if (value.subarray(0, 5).toString() === '%PDF-')
    return { mimeType: 'application/pdf', extension: 'pdf' };
  if (
    value.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return { mimeType: 'image/png', extension: 'png' };
  if (value[0] === 0xff && value[1] === 0xd8 && value[2] === 0xff)
    return { mimeType: 'image/jpeg', extension: 'jpg' };
  if (
    value.subarray(0, 4).toString() === 'RIFF' &&
    value.subarray(8, 12).toString() === 'WEBP'
  )
    return { mimeType: 'image/webp', extension: 'webp' };
  if (
    value.subarray(4, 8).toString() === 'ftyp' &&
    HEIC_BRANDS.has(value.subarray(8, 12).toString())
  )
    return { mimeType: 'image/heic', extension: 'heic' };
  return null;
}

@Injectable()
export class DocumentStorageService {
  private readonly bucket = process.env.R2_BUCKET;
  private readonly client = process.env.R2_ENDPOINT
    ? new S3Client({
        region: 'auto',
        endpoint: process.env.R2_ENDPOINT,
        credentials: {
          accessKeyId: process.env.R2_ACCESS_KEY_ID ?? '',
          secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? '',
        },
      })
    : undefined;

  validate(file: Express.Multer.File): DetectedDocumentFormat {
    const format = detectDocumentFormat(file.buffer);
    if (!format)
      throw new UnsupportedMediaTypeException(
        'Only valid JPG, PNG, WebP, HEIC, and PDF files are accepted',
      );
    if (file.size > 15 * 1024 * 1024)
      throw new UnsupportedMediaTypeException('Document exceeds 15 MB');
    return format;
  }

  async store(
    tenantId: string,
    file: Express.Multer.File,
  ): Promise<{ objectKey: string; scanMessage: string; mimeType: string }> {
    const format = this.validate(file);
    const suffix = format.extension;
    const id = randomUUID();
    const quarantine = `quarantine/${tenantId}/${id}.${suffix}`;
    const clean = `clean/${tenantId}/${id}.${suffix}`;
    if (!this.client || !this.bucket) {
      if (process.env.NODE_ENV === 'production')
        throw new ServiceUnavailableException('Document storage unavailable');
      return {
        objectKey: `local/${tenantId}/${id}.${suffix}`,
        scanMessage: 'local-development-scan',
        mimeType: format.mimeType,
      };
    }
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: quarantine,
        Body: file.buffer,
        ContentType: format.mimeType,
      }),
    );
    const scanMessage = await this.scan(file.buffer);
    if (scanMessage !== 'OK') {
      await this.client.send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: quarantine }),
      );
      throw new UnsupportedMediaTypeException(
        'Document failed malware scanning',
      );
    }
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: clean,
        CopySource: `${this.bucket}/${quarantine}`,
        MetadataDirective: 'COPY',
      }),
    );
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: quarantine }),
    );
    return { objectKey: clean, scanMessage, mimeType: format.mimeType };
  }

  async signedDownload(objectKey: string): Promise<string> {
    if (!this.client || !this.bucket)
      throw new ServiceUnavailableException('Document storage unavailable');
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: objectKey }),
      { expiresIn: 60 },
    );
  }

  private scan(buffer: Buffer): Promise<string> {
    const host = process.env.CLAMAV_HOST;
    const port = Number(process.env.CLAMAV_PORT ?? 3310);
    if (!host) {
      if (process.env.NODE_ENV === 'production')
        return Promise.reject(
          new ServiceUnavailableException('Malware scanner unavailable'),
        );
      return Promise.resolve('OK');
    }
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host, port });
      const chunks: Buffer[] = [];
      socket.setTimeout(15_000);
      socket.once('connect', () => {
        socket.write('zINSTREAM\0');
        const length = Buffer.alloc(4);
        length.writeUInt32BE(buffer.length);
        socket.write(length);
        socket.write(buffer);
        socket.write(Buffer.alloc(4));
      });
      socket.on('data', (value) => chunks.push(value));
      socket.once('end', () =>
        resolve(
          Buffer.concat(chunks).toString().includes('OK') ? 'OK' : 'FOUND',
        ),
      );
      socket.once('timeout', () => {
        socket.destroy();
        reject(new ServiceUnavailableException('Malware scanner timed out'));
      });
      socket.once('error', () =>
        reject(new ServiceUnavailableException('Malware scanner unavailable')),
      );
    });
  }
}
