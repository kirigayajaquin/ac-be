import { AwsClient } from 'aws4fetch';

export function createB2Client({ endpoint: value, bucket, keyId, appKey }) {
  const address = value?.trim() || '';
  const name = bucket?.trim();
  let endpoint;
  try { endpoint = new URL(address.includes('://') ? address : 'https://' + address); }
  catch { throw new Error('Konfigurasi Backblaze B2 tidak valid.'); }
  const region = /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/.exec(endpoint.hostname)?.[1];
  if (!region || endpoint.href !== endpoint.origin + '/' || endpoint.protocol !== 'https:' || endpoint.port
    || !/^[a-z0-9][a-z0-9.-]{4,49}$/i.test(name ?? '') || !keyId?.trim() || !appKey?.trim()) {
    throw new Error('Konfigurasi Backblaze B2 tidak valid.');
  }
  return {
    endpoint: endpoint.origin + '/' + name,
    client: new AwsClient({ accessKeyId: keyId.trim(), secretAccessKey: appKey.trim(), service: 's3', region }),
  };
}
