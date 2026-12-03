import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { getWeixinUploadUrl, type UploadMediaType, type WeixinApiOptions } from './api.js';

export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function aesEcbPaddedSize(size: number): number {
  return Math.ceil((size + 1) / 16) * 16;
}

export async function uploadWeixinMedia({
  filePath, toUserId, mediaType, apiOpts, cdnBaseUrl, fetchImpl = apiOpts.fetchImpl ?? fetch,
}: {
  filePath: string;
  toUserId: string;
  mediaType: UploadMediaType;
  apiOpts: WeixinApiOptions;
  cdnBaseUrl: string;
  fetchImpl?: typeof fetch;
}) {
  const plaintext = await fs.readFile(filePath);
  const fileSize = plaintext.length;
  const fileSizeCiphertext = aesEcbPaddedSize(fileSize);
  const filekey = randomBytes(16).toString('hex');
  const aeskey = randomBytes(16);
  const aeskeyHex = aeskey.toString('hex');
  const { upload_full_url, upload_param } = await getWeixinUploadUrl(apiOpts, {
    filekey,
    media_type: mediaType,
    to_user_id: toUserId,
    rawsize: fileSize,
    rawfilemd5: createHash('md5').update(plaintext).digest('hex'),
    filesize: fileSizeCiphertext,
    no_need_thumb: true,
    aeskey: aeskeyHex,
  });
  let url = upload_full_url?.trim();
  if (!url && upload_param) {
    url = `${cdnBaseUrl.replace(/\/+$/, '')}/upload?encrypted_query_param=${encodeURIComponent(upload_param)}&filekey=${encodeURIComponent(filekey)}`;
  }
  if (!url) throw new Error('WeChat getuploadurl did not return an upload URL');

  const ciphertext = encryptAesEcb(plaintext, aeskey);
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(ciphertext),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
    if (response?.ok) {
      const downloadEncryptedQueryParam = response.headers.get('x-encrypted-param');
      await response.body?.cancel();
      if (!downloadEncryptedQueryParam) throw new Error('WeChat CDN did not return x-encrypted-param');
      return { filekey, downloadEncryptedQueryParam, aeskeyHex, fileSize, fileSizeCiphertext };
    }
    await response?.body?.cancel();
    if (attempt === 3 || (response && response.status < 500)) {
      throw new Error(`WeChat CDN upload failed (${response ? `HTTP ${response.status}` : 'network error'})`);
    }
    await delay(150 * attempt);
  }
}
