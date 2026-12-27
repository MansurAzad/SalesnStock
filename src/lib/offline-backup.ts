import type { OutboxOp } from "@/lib/offline";

const FORMAT = "salesnstock-offline-queue-v1";
const KDF_ITERATIONS = 310_000;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type OfflineBackupPayload = {
  format: typeof FORMAT;
  projectId: string;
  userId: string;
  exportedAt: string;
  operations: OutboxOp[];
};

type EncryptedOfflineBackup = {
  format: typeof FORMAT;
  encryption: "AES-256-GCM";
  kdf: "PBKDF2-SHA-256";
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
};

export async function encryptOfflineOperations(
  operations: OutboxOp[],
  projectId: string,
  userId: string,
  passphrase: string,
) {
  requirePassphrase(passphrase);
  if (!projectId || !userId) throw new Error("Sign in before exporting offline operations.");
  for (const operation of operations) validateOperation(operation, userId);

  const cryptoApi = webCrypto();
  const salt = cryptoApi.getRandomValues(new Uint8Array(16));
  const iv = cryptoApi.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(cryptoApi, passphrase, salt);
  const payload: OfflineBackupPayload = {
    format: FORMAT,
    projectId,
    userId,
    exportedAt: new Date().toISOString(),
    operations,
  };
  const plaintext = encoder.encode(JSON.stringify(payload));
  if (plaintext.byteLength > MAX_FILE_BYTES) {
    throw new Error("Offline queue is too large to export as one encrypted file.");
  }
  const ciphertext = await cryptoApi.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  const encrypted: EncryptedOfflineBackup = {
    format: FORMAT,
    encryption: "AES-256-GCM",
    kdf: "PBKDF2-SHA-256",
    iterations: KDF_ITERATIONS,
    salt: toBase64(salt),
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(ciphertext)),
  };
  return JSON.stringify(encrypted);
}

export async function decryptOfflineOperations(
  serialized: string,
  projectId: string,
  userId: string,
  passphrase: string,
) {
  requirePassphrase(passphrase);
  if (encoder.encode(serialized).byteLength > MAX_FILE_BYTES * 2) {
    throw new Error("Offline backup file is too large.");
  }
  const encrypted = JSON.parse(serialized) as Partial<EncryptedOfflineBackup>;
  if (
    encrypted.format !== FORMAT ||
    encrypted.encryption !== "AES-256-GCM" ||
    encrypted.kdf !== "PBKDF2-SHA-256" ||
    encrypted.iterations !== KDF_ITERATIONS ||
    typeof encrypted.salt !== "string" ||
    typeof encrypted.iv !== "string" ||
    typeof encrypted.ciphertext !== "string"
  ) {
    throw new Error("This is not a supported encrypted offline backup.");
  }

  const salt = fromBase64(encrypted.salt);
  const iv = fromBase64(encrypted.iv);
  const ciphertext = fromBase64(encrypted.ciphertext);
  if (
    salt.byteLength !== 16 ||
    iv.byteLength !== 12 ||
    ciphertext.byteLength > MAX_FILE_BYTES + 16
  ) {
    throw new Error("Encrypted offline backup has invalid or oversized data.");
  }

  const cryptoApi = webCrypto();
  const key = await deriveKey(cryptoApi, passphrase, salt);
  let plaintext: ArrayBuffer;
  try {
    plaintext = await cryptoApi.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  } catch {
    throw new Error("Could not decrypt offline backup. Check the passphrase and file.");
  }
  const payload = JSON.parse(decoder.decode(plaintext)) as Partial<OfflineBackupPayload>;
  if (
    payload.format !== FORMAT ||
    payload.projectId !== projectId ||
    payload.userId !== userId ||
    !Array.isArray(payload.operations)
  ) {
    throw new Error("Offline backup belongs to a different project or user.");
  }
  const refs = new Set<string>();
  for (const operation of payload.operations) {
    validateOperation(operation, userId);
    if (refs.has(operation.client_ref))
      throw new Error("Offline backup contains duplicate entries.");
    refs.add(operation.client_ref);
  }
  return payload.operations;
}

function validateOperation(value: unknown, userId: string): asserts value is OutboxOp {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Offline backup contains an invalid operation.");
  }
  const operation = value as Partial<OutboxOp>;
  if (
    typeof operation.client_ref !== "string" ||
    operation.client_ref.length < 1 ||
    operation.client_ref.length > 100 ||
    ![
      "sale",
      "kisti",
      "expense",
      "retailer_credit_sale",
      "retailer_collection",
      "accessory_sale",
    ].includes(operation.kind ?? "") ||
    !operation.payload ||
    typeof operation.payload !== "object" ||
    Array.isArray(operation.payload) ||
    typeof operation.queued_at !== "string" ||
    Number.isNaN(Date.parse(operation.queued_at)) ||
    typeof operation.label !== "string" ||
    !["pending", "conflict"].includes(operation.state ?? "") ||
    operation.user_id !== userId ||
    (operation.error !== undefined && typeof operation.error !== "string")
  ) {
    throw new Error("Offline backup contains an invalid or differently owned operation.");
  }
}

function requirePassphrase(passphrase: string) {
  if (passphrase.length < 12) {
    throw new Error("Use a passphrase with at least 12 characters.");
  }
}

function webCrypto() {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Encrypted offline backup requires a secure browser context.");
  }
  return globalThis.crypto;
}

async function deriveKey(cryptoApi: Crypto, passphrase: string, salt: Uint8Array) {
  const saltBuffer = new ArrayBuffer(salt.byteLength);
  new Uint8Array(saltBuffer).set(salt);
  const material = await cryptoApi.subtle.importKey(
    "raw",
    encoder.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return cryptoApi.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBuffer, iterations: KDF_ITERATIONS },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function toBase64(bytes: Uint8Array) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function fromBase64(value: string) {
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new Error("Encrypted offline backup contains invalid base64 data.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
