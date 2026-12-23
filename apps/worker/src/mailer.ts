import nodemailer, { type Transporter } from 'nodemailer';

export interface EmailMessage {
  to: string[];
  subject: string;
  text: string;
  html?: string;
}

export interface Mailer {
  send(message: EmailMessage): Promise<{ messageId: string }>;
  close(): void;
}

export interface SmtpMailerConfig {
  host: string;
  port: number;
  from: string;
}

export function createMailpitMailer(config: SmtpMailerConfig): Mailer {
  const transporter: Transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: false,
    ignoreTLS: true,
  });

  return {
    async send(message: EmailMessage): Promise<{ messageId: string }> {
      if (message.to.length === 0) {
        return { messageId: 'skipped-no-recipients' };
      }
      const info = await transporter.sendMail({
        from: config.from,
        to: message.to.join(', '),
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
      });
      return { messageId: info.messageId };
    },
    close() {
      transporter.close();
    },
  };
}
