const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

export function snapshotAuthenticationData(exportedAt) {
  if (typeof exportedAt !== 'string' || !timestampPattern.test(exportedAt) ||
      !Number.isFinite(Date.parse(exportedAt))) {
    throw new Error('The protected snapshot has an invalid export timestamp.');
  }
  return new TextEncoder().encode('forma-issue-dashboard:snapshot:v1\n' + exportedAt);
}

function decodeBase64Url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    return null;
  }
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

export async function unlockSnapshot(bundle, keyText) {
  if (bundle?.version !== 1) throw new Error('This protected snapshot format is unsupported.');
  const additionalData = snapshotAuthenticationData(bundle.exportedAt);
  const iv = decodeBase64Url(bundle.iv);
  const ciphertext = decodeBase64Url(bundle.ciphertext);
  if (iv?.length !== 12 || !ciphertext || ciphertext.length <= 16) {
    throw new Error('The protected snapshot file is incomplete.');
  }

  const keyBytes = decodeBase64Url(typeof keyText === 'string' ? keyText.trim() : '');
  if (keyBytes?.length !== 32) throw new Error('Choose the unlock key file for this snapshot.');
  if (!globalThis.crypto?.subtle || typeof DecompressionStream !== 'function') {
    throw new Error('Use an up-to-date browser over HTTPS to open the protected snapshot.');
  }

  let plaintext;
  try {
    const key = await globalThis.crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
    plaintext = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData },
      key, ciphertext);
  } catch {
    throw new Error('This key could not unlock the snapshot.');
  }

  try {
    const decoded = new Blob([plaintext]).stream().pipeThrough(new DecompressionStream('gzip'));
    const snapshot = JSON.parse(await new Response(decoded).text());
    if (snapshot?.exportedAt !== bundle.exportedAt || typeof snapshot.snapshotDate !== 'string' ||
        !Array.isArray(snapshot.trackedBuildings) || !Array.isArray(snapshot.issues)) {
      throw new Error('Invalid snapshot');
    }
    return snapshot;
  } catch {
    throw new Error('The unlocked snapshot data could not be read.');
  }
}
