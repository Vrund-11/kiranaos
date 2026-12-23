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
  secure?: boolean;
  user?: string;
  pass?: string;
  nodeEnv?: string;
}

export function createMailpitMailer(config: SmtpMailerConfig): Mailer {
  const isProd = config.nodeEnv === 'production';
  const secure = config.secure ?? config.port === 465;
  const transporter: Transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure,
    ...(isProd
      ? { requireTLS: !secure, tls: { rejectUnauthorized: true } }
      : { ignoreTLS: !secure }),
    ...(config.user && config.pass
      ? { auth: { user: config.user, pass: config.pass } }
      : {}),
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
