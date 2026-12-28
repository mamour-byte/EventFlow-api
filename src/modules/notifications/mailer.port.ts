export const MAILER_PORT = Symbol('MAILER_PORT');

export interface MailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  attachments?: MailAttachment[];
}

export interface MailerPort {
  sendMail(message: MailMessage): Promise<{ messageId: string }>;
}
