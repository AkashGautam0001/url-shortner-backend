import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import logger from "../config/logger.config.js";
import type { ApiKeyScope, UserRole, UserStatus } from "../models/account.model.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../utils/errors/app.error.js";

export interface UserRecord {
  id: string;
  email: string;
  name?: string;
  role: UserRole;
  status: UserStatus;
  linksPerDay?: number;
  createdAt: Date;
}

export interface ApiKeyRecord {
  id: string;
  userId: string;
  lookupId: string;
  keyHash: string;
  name: string;
  scopes: ApiKeyScope[];
  lastUsedAt?: Date;
  revokedAt?: Date;
  createdAt: Date;
}

/** Persistence for users and API keys (MongoDB in production). */
export interface AccountStore {
  /** @throws ConflictError when the email is taken. */
  createUser(user: {
    email: string;
    name?: string;
    role: UserRole;
    linksPerDay?: number;
  }): Promise<UserRecord>;
  findUser(userId: string): Promise<UserRecord | null>;
  setUserStatus(userId: string, status: UserStatus): Promise<boolean>;
  createKey(key: Omit<ApiKeyRecord, "id" | "createdAt">): Promise<ApiKeyRecord>;
  findKeyByLookupId(lookupId: string): Promise<ApiKeyRecord | null>;
  listKeys(userId: string): Promise<ApiKeyRecord[]>;
  /** false if the key doesn't exist, isn't the user's, or is already revoked. */
  revokeKey(userId: string, keyId: string, at: Date): Promise<boolean>;
  /** Sets lastUsedAt only if it is older than `olderThan` (at most one write per interval). */
  touchKey(keyId: string, at: Date, olderThan: Date): Promise<void>;
}

/** Who is calling, resolved once per request from the Authorization header. */
export type Auth =
  | { kind: "anonymous" }
  /** The static ADMIN_API_TOKEN (bootstrap / break-glass access). */
  | { kind: "admin-token" }
  | { kind: "user"; user: UserRecord; keyId: string; scopes: readonly ApiKeyScope[] }
  /** A credential was sent but isn't valid: never fall back to anonymous. */
  | { kind: "invalid"; reason: "unknown" | "revoked" | "suspended" };

/** Full key format: "ush_" + 12 hex (lookup id) + "_" + 43 base64url chars (256-bit secret). */
const KEY_REGEX = /^ush_([0-9a-f]{12})_[A-Za-z0-9_-]{43}$/;
export const API_KEY_PREFIX = "ush_";

/** lastUsedAt is written at most once per minute per key, not on every request. */
const TOUCH_INTERVAL_MS = 60_000;

/**
 * SHA-256, not bcrypt: bcrypt/argon2 slow down guessing of low-entropy
 * passwords. A 256-bit random secret can't be guessed, so a fast hash loses
 * nothing, and authentication stays cheap enough to run on every request.
 */
const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

const sameHash = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

export interface IssuedKey {
  /** Shown once; only its hash is stored. */
  apiKey: string;
  id: string;
  prefix: string;
  name: string;
  scopes: ApiKeyScope[];
  createdAt: Date;
}

/**
 * Users and API keys. There is no password login: this is an API product,
 * so callers authenticate with keys, and accounts are created by an admin.
 */
export class AccountService {
  constructor(private readonly store: AccountStore) {}

  /** Resolves a bearer credential that looks like an API key. */
  async authenticate(apiKey: string): Promise<Auth> {
    const match = KEY_REGEX.exec(apiKey);
    if (!match) return { kind: "invalid", reason: "unknown" };

    const key = await this.store.findKeyByLookupId(match[1]);
    // Compare hashes in constant time so timing can't reveal a near miss.
    if (!key || !sameHash(hashKey(apiKey), key.keyHash)) {
      return { kind: "invalid", reason: "unknown" };
    }
    if (key.revokedAt) return { kind: "invalid", reason: "revoked" };

    const user = await this.store.findUser(key.userId);
    if (!user) return { kind: "invalid", reason: "unknown" };
    if (user.status !== "active") return { kind: "invalid", reason: "suspended" };

    const now = new Date();
    this.store
      .touchKey(key.id, now, new Date(now.getTime() - TOUCH_INTERVAL_MS))
      .catch((error: unknown) => {
        logger.warn("Failed to update key lastUsedAt", {
          keyId: key.id,
          message: error instanceof Error ? error.message : String(error),
        });
      });

    return { kind: "user", user, keyId: key.id, scopes: key.scopes };
  }

  /** Admin: creates a user and their first key (all scopes). */
  async createUser(input: { email: string; name?: string; role?: UserRole; linksPerDay?: number }) {
    const user = await this.store.createUser({ ...input, role: input.role ?? "user" });
    const key = await this.issueKey(user.id, "default", [
      "links:read",
      "links:write",
      "keys:manage",
    ]);
    logger.info("User created", { userId: user.id, role: user.role });
    return { user: this.presentUser(user), apiKey: key };
  }

  async setUserStatus(userId: string, status: UserStatus) {
    if (!(await this.store.setUserStatus(userId, status))) {
      throw new NotFoundError("User not found");
    }
    logger.warn("User status changed", { userId, status });
    return { userId, status };
  }

  async getUser(userId: string) {
    const user = await this.store.findUser(userId);
    if (!user) throw new NotFoundError("User not found");
    return this.presentUser(user);
  }

  /** A key can only create keys with scopes it has itself (no privilege escalation). */
  async createKey(
    caller: { userId: string; scopes: readonly ApiKeyScope[] },
    input: { name: string; scopes: ApiKeyScope[] },
  ) {
    const missing = input.scopes.filter((scope) => !caller.scopes.includes(scope));
    if (missing.length > 0) {
      throw new ForbiddenError(`Can't grant scopes this key doesn't have: ${missing.join(", ")}`);
    }
    return this.issueKey(caller.userId, input.name, input.scopes);
  }

  async listKeys(userId: string) {
    const keys = await this.store.listKeys(userId);
    return keys.map((key) => ({
      id: key.id,
      prefix: `${API_KEY_PREFIX}${key.lookupId}`,
      name: key.name,
      scopes: key.scopes,
      createdAt: key.createdAt,
      lastUsedAt: key.lastUsedAt ?? null,
      revokedAt: key.revokedAt ?? null,
    }));
  }

  async revokeKey(userId: string, keyId: string) {
    if (!(await this.store.revokeKey(userId, keyId, new Date()))) {
      throw new NotFoundError("API key not found");
    }
    logger.info("API key revoked", { userId, keyId });
    return { id: keyId, revoked: true as const };
  }

  private async issueKey(userId: string, name: string, scopes: ApiKeyScope[]): Promise<IssuedKey> {
    if (scopes.length === 0) throw new BadRequestError("A key needs at least one scope");
    const lookupId = randomBytes(6).toString("hex");
    const apiKey = `${API_KEY_PREFIX}${lookupId}_${randomBytes(32).toString("base64url")}`;

    let record: ApiKeyRecord;
    try {
      record = await this.store.createKey({
        userId,
        lookupId,
        keyHash: hashKey(apiKey),
        name,
        scopes,
      });
    } catch (error) {
      // 48-bit lookup ids: a clash is astronomically unlikely, but never silent.
      if (error instanceof ConflictError) return this.issueKey(userId, name, scopes);
      throw error;
    }
    return {
      apiKey,
      id: record.id,
      prefix: `${API_KEY_PREFIX}${lookupId}`,
      name,
      scopes,
      createdAt: record.createdAt,
    };
  }

  private presentUser(user: UserRecord) {
    return {
      id: user.id,
      email: user.email,
      name: user.name ?? null,
      role: user.role,
      status: user.status,
      linksPerDay: user.linksPerDay ?? null,
      createdAt: user.createdAt,
    };
  }
}
