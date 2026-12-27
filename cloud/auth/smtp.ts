import net from 'node:net';
import tls from 'node:tls';

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
}

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
}

export type EmailSender = (message: EmailMessage) => Promise<void>;

const MAX_SMTP_LINE_BUFFER = 64 * 1024;

function sanitizeHeader(value: string): string {
  return value.replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').trim();
}

function encodeSubjectHeader(subject: string): string {
  const clean = sanitizeHeader(subject);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function extractAddrSpec(raw: string, label: string): string {
  const clean = sanitizeHeader(raw);
  const angleMatch = /<([^<>]+)>$/.exec(clean);
  const addr = (angleMatch ? angleMatch[1] : clean).trim();
  if (!addr || /[<>\\\s\u0000-\u001f\u007f]/.test(addr) || !/^[^@]+@[^@]+\.[^@]+$/.test(addr)) {
    throw new Error(`Invalid SMTP ${label} address`);
  }
  return addr;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

function readSmtpLine(socket: net.Socket | tls.TLSSocket, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('SMTP response timeout'));
    }, timeoutMs);
    const fail = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_SMTP_LINE_BUFFER) {
        fail(new Error('SMTP response exceeded buffer limit'));
        return;
      }
      const lines = buffer.split('\r\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (/^\d{3} /.test(line)) {
          cleanup();
          resolve(line);
          return;
        }
      }
    };
    const onErr = (err: Error) => fail(err);
    const onEnd = () => fail(new Error('SMTP connection closed unexpectedly'));
    const onTimeout = () => fail(new Error('SMTP socket timeout'));
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onErr);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
      socket.off('timeout', onTimeout);
    };
    socket.on('data', onData);
    socket.once('error', onErr);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
    socket.once('timeout', onTimeout);
  });
}

async function command(
  socket: net.Socket | tls.TLSSocket,
  line: string,
  expectedPrefix: string,
  timeoutMs: number,
): Promise<string> {
  socket.write(line + '\r\n');
  const reply = await readSmtpLine(socket, timeoutMs);
  if (!reply.startsWith(expectedPrefix)) {
    throw new Error(`SMTP command failed with status ${reply.slice(0, 3)}`);
  }
  return reply;
}

export function createSmtpSender(config: SmtpConfig, timeoutMs = 10_000): EmailSender {
  return async (message) => {
    const fromAddr = extractAddrSpec(config.from, 'from');
    const toAddr = extractAddrSpec(message.to, 'to');
    const fromHeader = sanitizeHeader(config.from);
    let socket: net.Socket | tls.TLSSocket = config.secure
      ? tls.connect({ host: config.host, port: config.port, servername: config.host })
      : net.connect({ host: config.host, port: config.port });
    socket.setTimeout(timeoutMs);
    try {
      const greeting = await readSmtpLine(socket, timeoutMs);
      if (!greeting.startsWith('220')) throw new Error('SMTP greeting rejected');
      await command(socket, 'EHLO opentv-cloud', '250', timeoutMs);
      if (!config.secure && !isLoopbackHost(config.host)) {
        await command(socket, 'STARTTLS', '220', timeoutMs);
        const upgraded = tls.connect({ socket, servername: config.host });
        upgraded.setTimeout(timeoutMs);
        socket = upgraded;
        await command(socket, 'EHLO opentv-cloud', '250', timeoutMs);
      }
      const authPlain = Buffer.from(`\0${config.user}\0${config.pass}`, 'utf8').toString('base64');
      await command(socket, `AUTH PLAIN ${authPlain}`, '235', timeoutMs);
      await command(socket, `MAIL FROM:<${fromAddr}>`, '250', timeoutMs);
      await command(socket, `RCPT TO:<${toAddr}>`, '250', timeoutMs);
      await command(socket, 'DATA', '354', timeoutMs);
      const body = [
        `From: ${fromHeader.includes('<') ? fromHeader : `<${fromAddr}>`}`,
        `To: <${toAddr}>`,
        `Subject: ${encodeSubjectHeader(message.subject)}`,
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        message.text.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..'),
        '.',
      ].join('\r\n');
      await command(socket, body, '250', timeoutMs);
      socket.write('QUIT\r\n');
    } finally {
      socket.destroy();
    }
  };
}
