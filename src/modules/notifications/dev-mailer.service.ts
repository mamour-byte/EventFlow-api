import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.validation';
import type { MailMessage, MailerPort } from './mailer.port';

function stripHeaderBreaks(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function encodeHeaderUtf8(value: string): string {
  const clean = stripHeaderBreaks(value);
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function wrapBase64(buf: Buffer): string {
  return (buf.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
}

/**
 * Development mailer: writes an .html preview AND a real RFC 5322 / MIME multipart/mixed
 * .eml file (with base64-encoded PDF attachments) under <STORAGE_DIR>/emails/.
 */
@Injectable()
export class DevMailerService implements MailerPort {
  private readonly logger = new Logger(DevMailerService.name);
  private readonly emailsDir: string;

  constructor(config: ConfigService<Env, true>) {
    const rootDir = path.resolve(
      process.cwd(),
      config.get('STORAGE_DIR', { infer: true }),
    );
    this.emailsDir = path.join(rootDir, 'emails');
  }

  async sendMail(message: MailMessage): Promise<{ messageId: string }> {
    await fs.mkdir(this.emailsDir, { recursive: true });

    const stamp = `${Date.now()}-${randomBytes(4).toString('hex')}`;
    const safeTo = message.to.replace(/[^a-zA-Z0-9._@-]/g, '_').slice(0, 80);
    const baseName = `${stamp}-${safeTo}`;
    const messageId = `<${baseName}@eventflow.local>`;

    const htmlPath = path.join(this.emailsDir, `${baseName}.html`);
    const emlPath = path.join(this.emailsDir, `${baseName}.eml`);

    const boundary = `----EventFlowBoundary${randomBytes(12).toString('hex')}`;
    const from = 'EventFlow <no-reply@eventflow.sn>';
    const lines: string[] = [
      `From: ${from}`,
      `To: ${stripHeaderBreaks(message.to)}`,
      `Subject: ${encodeHeaderUtf8(message.subject)}`,
      `Message-ID: ${messageId}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `This is a multi-part message in MIME format.`,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      wrapBase64(Buffer.from(message.html, 'utf8')),
    ];

    for (const att of message.attachments ?? []) {
      const safeFilename = stripHeaderBreaks(att.filename).replace(/["\\]/g, '_');
      lines.push(
        '',
        `--${boundary}`,
        `Content-Type: ${att.contentType}; name="${safeFilename}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${safeFilename}"`,
        '',
        wrapBase64(att.content),
      );
    }

    lines.push('', `--${boundary}--`, '');

    await Promise.all([
      fs.writeFile(htmlPath, message.html, 'utf8'),
      fs.writeFile(emlPath, lines.join('\r\n'), 'utf8'),
    ]);

    this.logger.log(
      `Email de développement écrit: ${emlPath} (vers ${message.to}, ${message.attachments?.length ?? 0} PJ)`,
    );

    return { messageId };
  }
}
