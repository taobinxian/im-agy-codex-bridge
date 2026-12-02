import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

export interface TelegramRequestOptions {
  proxyUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface TelegramApiEnvelope<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

export class TelegramApiError extends Error {
  readonly statusCode: number;
  readonly errorCode?: number;
  readonly method: string;

  constructor(method: string, statusCode: number, message: string, errorCode?: number) {
    super(message);
    this.name = 'TelegramApiError';
    this.method = method;
    this.statusCode = statusCode;
    this.errorCode = errorCode;
  }
}

function createTunnelSocket(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<tls.TLSSocket | import('node:net').Socket> {
  const protocol = proxyUrl.protocol.toLowerCase();
  if (protocol.startsWith('socks')) {
    return Promise.reject(
      new Error(
        `SOCKS proxy (${proxyUrl.protocol}) is not supported directly by built-in transport; please configure TELEGRAM_PROXY_URL with your proxy's HTTP port (e.g. http://127.0.0.1:1082).`,
      ),
    );
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    return Promise.reject(new Error(`Unsupported TELEGRAM_PROXY_URL protocol: ${proxyUrl.protocol}`));
  }

  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxyUrl.port) || (protocol === 'https:' ? 443 : 80);
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    };
    if (proxyUrl.username || proxyUrl.password) {
      const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
    }

    const transport = protocol === 'https:' ? https : http;
    const req = transport.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    });

    const onAbort = () => {
      req.destroy(new Error('Telegram request aborted'));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    req.on('connect', (res, socket) => {
      cleanup();
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`HTTP proxy CONNECT failed with status ${res.statusCode}`));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: targetHost,
      });
      tlsSocket.once('error', (err) => reject(err));
      tlsSocket.once('secureConnect', () => resolve(tlsSocket));
    });

    req.on('timeout', () => {
      cleanup();
      req.destroy(new Error(`Proxy CONNECT timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      cleanup();
      reject(err);
    });

    req.end();
  });
}

async function performTelegramRequest<T>(
  apiBaseUrl: string,
  token: string,
  method: string,
  body: Buffer,
  contentType: string,
  options: TelegramRequestOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 35_000;
  const base = apiBaseUrl.replace(/\/+$/, '');
  const targetUrl = new URL(`${base}/bot${token}/${method}`);
  const isHttps = targetUrl.protocol === 'https:';
  const targetPort = Number(targetUrl.port) || (isHttps ? 443 : 80);

  let tunnelSocket: tls.TLSSocket | import('node:net').Socket | undefined;
  if (options.proxyUrl) {
    const proxyParsed = new URL(options.proxyUrl);
    if (isHttps) {
      tunnelSocket = await createTunnelSocket(
        proxyParsed,
        targetUrl.hostname,
        targetPort,
        timeoutMs,
        options.signal,
      );
    }
  }

  return new Promise<T>((resolve, reject) => {
    const reqOptions: https.RequestOptions = {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetPort,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(body.byteLength),
      },
      timeout: timeoutMs,
      ...(tunnelSocket ? { createConnection: () => tunnelSocket } : {}),
    };

    const transport = isHttps ? https : http;
    const req = transport.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        cleanup();
        const rawText = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode ?? 0;
        let parsed: TelegramApiEnvelope<T> | undefined;
        try {
          parsed = JSON.parse(rawText) as TelegramApiEnvelope<T>;
        } catch {
          reject(
            new TelegramApiError(
              method,
              status,
              `Telegram API ${method} returned non-JSON response (HTTP ${status}): ${rawText.slice(0, 200)}`,
            ),
          );
          return;
        }

        if (!parsed.ok) {
          reject(
            new TelegramApiError(
              method,
              status,
              `Telegram API ${method} failed (${parsed.error_code ?? status}): ${parsed.description ?? 'unknown error'}`,
              parsed.error_code,
            ),
          );
          return;
        }

        resolve(parsed.result as T);
      });
    });

    const onAbort = () => {
      req.destroy(new Error('Telegram request aborted'));
    };
    if (options.signal) {
      if (options.signal.aborted) {
        cleanup();
        tunnelSocket?.destroy();
        reject(new Error('Telegram request aborted'));
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    function cleanup() {
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
    }

    req.on('timeout', () => {
      cleanup();
      req.destroy(new Error(`Telegram API ${method} timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      cleanup();
      reject(err);
    });

    req.write(body);
    req.end();
  });
}

export async function telegramApiJson<T>(
  apiBaseUrl: string,
  token: string,
  method: string,
  payload: Record<string, unknown> = {},
  options?: TelegramRequestOptions,
): Promise<T> {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  return performTelegramRequest<T>(
    apiBaseUrl,
    token,
    method,
    body,
    'application/json; charset=utf-8',
    options,
  );
}

export async function telegramApiMultipart<T>(
  apiBaseUrl: string,
  token: string,
  method: string,
  fields: Record<string, string>,
  fileField: {
    fieldName: string;
    filePath: string;
    fileName: string;
    contentType: string;
  },
  options?: TelegramRequestOptions,
): Promise<T> {
  const boundary = `----FeishuAgyCodexTg${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];

  for (const [key, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
        'utf8',
      ),
    );
  }

  const fileBytes = await fs.promises.readFile(fileField.filePath);
  const safeFileName = fileField.fileName.replace(/["\r\n]/g, '_');
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.fieldName}"; filename="${safeFileName}"\r\nContent-Type: ${fileField.contentType}\r\n\r\n`,
      'utf8',
    ),
  );
  chunks.push(fileBytes);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));

  const body = Buffer.concat(chunks);
  return performTelegramRequest<T>(
    apiBaseUrl,
    token,
    method,
    body,
    `multipart/form-data; boundary=${boundary}`,
    options,
  );
}
