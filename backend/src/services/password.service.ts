
import {
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";

const KEY_LENGTH = 64;
const SALT_LENGTH = 16;

const SCRYPT_OPTIONS = {
  N: 32768,
  r: 8,
  p: 3,
  maxmem: 64 * 1024 * 1024,
};

const HASH_PREFIX = "scrypt$v1$32768$8$3";

function deriveKey(
  password: string,
  salt: Buffer
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      KEY_LENGTH,
      SCRYPT_OPTIONS,
      (error, derivedKey) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(derivedKey);
      }
    );
  });
}

function validatePassword(password: string): void {
  if (
    typeof password !== "string" ||
    password.length < 15 ||
    Buffer.byteLength(password, "utf8") > 1024
  ) {
    throw new Error(
      "Password must contain at least 15 characters and must not exceed 1024 bytes"
    );
  }
}

export async function hashPassword(
  password: string
): Promise<string> {
  validatePassword(password);

  const salt = randomBytes(SALT_LENGTH);

  const derivedKey = await deriveKey(
    password,
    salt
  );

  return [
    HASH_PREFIX,
    salt.toString("hex"),
    derivedKey.toString("hex"),
  ].join("$");
}

export async function verifyPassword(
  password: string,
  storedHash: string
): Promise<boolean> {
  if (
    typeof password !== "string" ||
    typeof storedHash !== "string" ||
    Buffer.byteLength(password, "utf8") > 1024
  ) {
    return false;
  }

  const parts = storedHash.split("$");

  if (parts.length !== 7) {
    return false;
  }

  const prefix = parts.slice(0, 5).join("$");

  if (prefix !== HASH_PREFIX) {
    return false;
  }

  const saltHex = parts[5];
  const hashHex = parts[6];

  if (
    !/^[a-f0-9]{32}$/i.test(saltHex) ||
    !/^[a-f0-9]{128}$/i.test(hashHex)
  ) {
    return false;
  }

  const salt = Buffer.from(saltHex, "hex");

  const expectedHash = Buffer.from(
    hashHex,
    "hex"
  );

  const actualHash = await deriveKey(
    password,
    salt
  );

  return timingSafeEqual(
    actualHash,
    expectedHash
  );
}
