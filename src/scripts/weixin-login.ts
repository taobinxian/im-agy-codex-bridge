import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import QRCode from 'qrcode';
import { resolveWeixinCredentialFile, type BotId, type WeixinCredentials } from '../config.js';
import { DEFAULT_WEIXIN_BASE_URL, fetchWeixinQrCode, pollWeixinQrStatus } from '../weixin/api.js';
import { writePrivateJson } from '../weixin/storage.js';

export async function runWeixinLogin({
  id, baseUrl, credentialFile, askVerifyCode, fetchImpl,
}: {
  id: BotId;
  baseUrl: string;
  credentialFile: string;
  askVerifyCode: () => Promise<string>;
  fetchImpl?: typeof fetch;
}): Promise<WeixinCredentials> {
  for (let refreshes = 0; refreshes <= 3; refreshes += 1) {
    const qr = await fetchWeixinQrCode(baseUrl, '3', fetchImpl);
    if (!qr.qrcode || !qr.qrcode_img_content) throw new Error('WeChat did not return a pairing QR code');
    console.log(await QRCode.toString(qr.qrcode_img_content, { type: 'terminal', small: true }));
    console.log(qr.qrcode_img_content);

    let pollingBase = baseUrl;
    let verifyCode: string | undefined;
    let scanned = false;
    for (;;) {
      const response = await pollWeixinQrStatus(pollingBase, qr.qrcode, verifyCode, fetchImpl);
      if (response.status === 'expired') {
        if (refreshes < 3) console.log('QR code expired. Refreshing...');
        break;
      }

      switch (response.status) {
        case 'wait':
          await delay(1000);
          break;
        case 'scaned':
          verifyCode = undefined;
          if (!scanned) console.log('Scanned, confirm on phone...');
          scanned = true;
          await delay(1000);
          break;
        case 'scaned_but_redirect':
          if (!response.redirect_host) throw new Error('WeChat QR status is missing redirect_host');
          pollingBase = `https://${response.redirect_host}`;
          break;
        case 'need_verifycode':
          verifyCode = (await askVerifyCode()).trim();
          break;
        case 'confirmed': {
          if (!response.bot_token?.trim()) throw new Error('WeChat confirmed pairing without a bot token');
          const credentials: WeixinCredentials = {
            botToken: response.bot_token,
            accountId: response.ilink_bot_id,
            baseUrl: response.baseurl?.trim() || pollingBase,
            userId: response.ilink_user_id,
            updatedAt: new Date().toISOString(),
          };
          await writePrivateJson(credentialFile, credentials);
          console.log(`Saved ${id} credentials to ${credentialFile} (mode 600).`);
          console.log(`accountId=${credentials.accountId ?? 'unknown'}`);
          console.log(`userId=${credentials.userId ?? 'unknown'}`);
          const key = id === 'codex' ? 'WEIXIN_CODEX_CREDENTIAL_FILE' : 'WEIXIN_CREDENTIAL_FILE';
          console.log(`Set ${key}=${JSON.stringify(credentialFile)} in .env if using a custom path.`);
          if (credentials.userId) console.log(`To restrict access, set WEIXIN_ALLOWED_USER_IDS=${credentials.userId}.`);
          console.log('Run npm run check-bots to check the bridge configuration.');
          console.log('Do not reuse an OpenClaw token. Pair a separate WeChat bot for this bridge.');
          return credentials;
        }
        default:
          throw new Error(`WeChat pairing stopped (QR status: ${response.status ?? 'missing'})`);
      }
    }
  }
  throw new Error('WeChat QR code expired after three refreshes. Run "npm run weixin-login" to try again.');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: npm run weixin-login [-- --bot agy|codex]');
    return;
  }
  const id = args.length === 0 ? 'agy' : args[1];
  if ((args.length && (args.length !== 2 || args[0] !== '--bot')) || (id !== 'agy' && id !== 'codex')) {
    throw new Error('Usage: npm run weixin-login [-- --bot agy|codex]');
  }

  dotenv.config();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.pause();
  try {
    await runWeixinLogin({
      id,
      baseUrl: process.env.WEIXIN_BASE_URL?.trim() || DEFAULT_WEIXIN_BASE_URL,
      credentialFile: resolveWeixinCredentialFile(id),
      askVerifyCode: async () => {
        rl.resume();
        try {
          return await rl.question('Enter the verification code shown on your phone: ');
        } finally {
          rl.pause();
        }
      },
    });
  } finally {
    rl.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('WeChat login failed:', err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
