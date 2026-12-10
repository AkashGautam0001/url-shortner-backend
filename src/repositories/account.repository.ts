import { isValidObjectId, Types } from "mongoose";
import { ApiKey, User, type IApiKey, type IUser } from "../models/account.model.js";
import type { UserStatus } from "../models/account.model.js";
import type { AccountStore, ApiKeyRecord, UserRecord } from "../services/account.service.js";
import { ConflictError } from "../utils/errors/app.error.js";

const isDuplicateKeyError = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: number }).code === 11000;

const toUser = (user: IUser): UserRecord => ({
  id: user._id.toString(),
  email: user.email,
  name: user.name,
  role: user.role,
  status: user.status,
  linksPerDay: user.linksPerDay,
  createdAt: user.createdAt,
});

const toKey = (key: IApiKey): ApiKeyRecord => ({
  id: key._id.toString(),
  userId: key.userId.toString(),
  lookupId: key.lookupId,
  keyHash: key.keyHash,
  name: key.name,
  scopes: key.scopes,
  lastUsedAt: key.lastUsedAt,
  revokedAt: key.revokedAt,
  createdAt: key.createdAt,
});

export class AccountRepository implements AccountStore {
  async createUser(user: Parameters<AccountStore["createUser"]>[0]): Promise<UserRecord> {
    try {
      const created = await User.create(user);
      return toUser(created.toObject());
    } catch (error) {
      if (isDuplicateKeyError(error)) throw new ConflictError("A user with this email exists");
      throw error;
    }
  }

  async findUser(userId: string): Promise<UserRecord | null> {
    if (!isValidObjectId(userId)) return null;
    const user = await User.findById(userId).lean<IUser>();
    return user ? toUser(user) : null;
  }

  async setUserStatus(userId: string, status: UserStatus): Promise<boolean> {
    if (!isValidObjectId(userId)) return false;
    const result = await User.updateOne({ _id: userId }, { $set: { status } });
    return result.matchedCount > 0;
  }

  async createKey(key: Omit<ApiKeyRecord, "id" | "createdAt">): Promise<ApiKeyRecord> {
    try {
      const created = await ApiKey.create({ ...key, userId: new Types.ObjectId(key.userId) });
      return toKey(created.toObject());
    } catch (error) {
      if (isDuplicateKeyError(error)) throw new ConflictError("API key id clash");
      throw error;
    }
  }

  async findKeyByLookupId(lookupId: string): Promise<ApiKeyRecord | null> {
    const key = await ApiKey.findOne({ lookupId }).lean<IApiKey>();
    return key ? toKey(key) : null;
  }

  async listKeys(userId: string): Promise<ApiKeyRecord[]> {
    if (!isValidObjectId(userId)) return [];
    const keys = await ApiKey.find({ userId }).sort({ createdAt: -1 }).lean<IApiKey[]>();
    return keys.map(toKey);
  }

  async revokeKey(userId: string, keyId: string, at: Date): Promise<boolean> {
    if (!isValidObjectId(keyId) || !isValidObjectId(userId)) return false;
    const result = await ApiKey.updateOne(
      { _id: keyId, userId, revokedAt: { $exists: false } },
      { $set: { revokedAt: at } },
    );
    return result.matchedCount > 0;
  }

  async touchKey(keyId: string, at: Date, olderThan: Date): Promise<void> {
    await ApiKey.updateOne(
      {
        _id: keyId,
        $or: [{ lastUsedAt: { $exists: false } }, { lastUsedAt: { $lt: olderThan } }],
      },
      { $set: { lastUsedAt: at } },
    );
  }
}
