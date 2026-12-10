import mongoose, { Schema, type Types } from "mongoose";

export const USER_ROLES = ["user", "admin"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const USER_STATUSES = ["active", "suspended"] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

/** What an API key may do. A key can only create keys with a subset of its own scopes. */
export const API_KEY_SCOPES = ["links:read", "links:write", "keys:manage"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export interface IUser {
  _id: Types.ObjectId;
  /** Lowercased; unique. */
  email: string;
  name?: string;
  role: UserRole;
  status: UserStatus;
  /** Overrides DAILY_LINK_QUOTA for this user. */
  linksPerDay?: number;
  createdAt: Date;
  updatedAt: Date;
}

const userSchema = new Schema<IUser>(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, trim: true },
    role: { type: String, enum: USER_ROLES, default: "user" },
    status: { type: String, enum: USER_STATUSES, default: "active" },
    linksPerDay: { type: Number },
  },
  { timestamps: true },
);

export const User = mongoose.model<IUser>("User", userSchema);

export interface IApiKey {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  /** Public part of the key ("ush_<lookupId>_..."), used to find it in one indexed read. */
  lookupId: string;
  /** SHA-256 of the whole key. The key itself is never stored. */
  keyHash: string;
  name: string;
  scopes: ApiKeyScope[];
  lastUsedAt?: Date;
  revokedAt?: Date;
  createdAt: Date;
}

const apiKeySchema = new Schema<IApiKey>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    lookupId: { type: String, required: true, unique: true },
    keyHash: { type: String, required: true },
    name: { type: String, required: true, trim: true },
    scopes: { type: [String], enum: API_KEY_SCOPES, required: true },
    lastUsedAt: { type: Date },
    revokedAt: { type: Date },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

// "My keys", newest first.
apiKeySchema.index({ userId: 1, createdAt: -1 });

export const ApiKey = mongoose.model<IApiKey>("ApiKey", apiKeySchema);
