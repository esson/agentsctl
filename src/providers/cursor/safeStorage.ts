import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { errorMessage, isRecord, ProviderError } from "../util.js";

// Cursor encrypts cursorAuth/accessToken and cursorAuth/refreshToken at rest:
//   "cursor-safe-storage:v1:" + base64(Electron safeStorage.encryptString(token))
// Contract: docs/providers/cursor-usage.md "Token encryption at rest". Never log keys or tokens.

export const SEALED_PREFIX = "cursor-safe-storage:v1:";

export function isSealed(value: string): boolean {
  return value.startsWith(SEALED_PREFIX);
}

/** Electron safeStorage for one Cursor profile: the raw (unprefixed) ciphertext format. */
export interface SafeStorageCipher {
  decrypt(data: Buffer): string;
  encrypt(text: string): Buffer;
}

export function unseal(cipher: SafeStorageCipher, value: string): string {
  return cipher.decrypt(Buffer.from(value.slice(SEALED_PREFIX.length), "base64"));
}

export function seal(cipher: SafeStorageCipher, token: string): string {
  return SEALED_PREFIX + cipher.encrypt(token).toString("base64");
}

const V10 = Buffer.from("v10", "latin1");

function version(data: Buffer): string {
  return data.subarray(0, 3).toString("latin1");
}

/** Windows: "v10" + 12-byte nonce + AES-256-GCM ciphertext + 16-byte tag. */
export function aesGcmCipher(key: Buffer): SafeStorageCipher {
  return {
    decrypt(data) {
      if (version(data) !== "v10" || data.length < 3 + 12 + 16) throw new Error("unknown ciphertext format");
      const d = createDecipheriv("aes-256-gcm", key, data.subarray(3, 15));
      d.setAuthTag(data.subarray(data.length - 16));
      return Buffer.concat([d.update(data.subarray(15, data.length - 16)), d.final()]).toString("utf8");
    },
    encrypt(text) {
      const nonce = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", key, nonce);
      return Buffer.concat([V10, nonce, c.update(text, "utf8"), c.final(), c.getAuthTag()]);
    },
  };
}

/** macOS / Linux: "v10" + AES-128-CBC (IV = 16 spaces), key = PBKDF2-SHA1(password, "saltysalt"). */
export function aesCbcCipher(password: string, iterations: number): SafeStorageCipher {
  const key = pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1");
  const iv = Buffer.alloc(16, " ");
  return {
    decrypt(data) {
      const v = version(data);
      if (v === "v11") throw new Error("encrypted with the desktop keyring, which agentsctl cannot read");
      if (v !== "v10") throw new Error("unknown ciphertext format");
      const d = createDecipheriv("aes-128-cbc", key, iv);
      return Buffer.concat([d.update(data.subarray(3)), d.final()]).toString("utf8");
    },
    encrypt(text) {
      const c = createCipheriv("aes-128-cbc", key, iv);
      return Buffer.concat([V10, c.update(text, "utf8"), c.final()]);
    },
  };
}

function run(file: string, args: string[], stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { windowsHide: true, timeout: 15000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim().split(/\r?\n/)[0]));
      resolve(stdout.trim());
    });
    child.stdin?.end(stdin ?? "");
  });
}

const DPAPI_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($in, $null, 'CurrentUser'))
`;

/** Windows: the AES key is in "<userData>/Local State" (os_crypt.encrypted_key), wrapped with DPAPI. */
async function windowsKey(userDataDir: string): Promise<Buffer> {
  const state: unknown = JSON.parse(await readFile(path.join(userDataDir, "Local State"), "utf8"));
  const osCrypt = isRecord(state) ? state.os_crypt : undefined;
  const encoded = isRecord(osCrypt) ? osCrypt.encrypted_key : undefined;
  if (typeof encoded !== "string") throw new Error("no os_crypt.encrypted_key in Local State");
  const wrapped = Buffer.from(encoded, "base64");
  if (wrapped.subarray(0, 5).toString("latin1") !== "DPAPI") throw new Error("unknown key format in Local State");
  const script = Buffer.from(DPAPI_SCRIPT, "utf16le").toString("base64");
  const out = await run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", script],
    wrapped.subarray(5).toString("base64"),
  );
  const key = Buffer.from(out, "base64");
  if (key.length !== 32) throw new Error("unexpected key length");
  return key;
}

/**
 * The cipher Cursor's own safeStorage uses for the profile in `userDataDir` (the folder that holds
 * "Local State" and "User"). Throws ProviderError when the key cannot be read.
 */
export async function loadSafeStorageCipher(userDataDir: string): Promise<SafeStorageCipher> {
  try {
    if (process.platform === "win32") return aesGcmCipher(await windowsKey(userDataDir));
    if (process.platform === "darwin") {
      return aesCbcCipher(await run("security", ["find-generic-password", "-w", "-s", "Cursor Safe Storage"]), 1003);
    }
    return aesCbcCipher("peanuts", 1);
  } catch (e) {
    throw new ProviderError(`cannot read the key for Cursor's encrypted login: ${errorMessage(e)}`);
  }
}
