import mongoose, { type Document, Schema } from "mongoose";
import type { LinkStatus } from "../services/safety.service.js";

export interface IUrl extends Document {
  originalUrl: string;
  shortUrl: string;
  clicks: number;
  /** Normalised destination host, e.g. "docs.example.com". */
  domain?: string;
  /** Host labels reversed ("com.example.docs") so "domain + all subdomains" is a prefix query. */
  domainKey?: string;
  status: LinkStatus;
  statusReason?: string;
  lastScannedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export const LINK_STATUSES: readonly LinkStatus[] = ["active", "flagged", "blocked"];

/** "docs.example.com" -> "com.example.docs" */
export const toDomainKey = (domain: string) => domain.split(".").reverse().join(".");

const urlSchema = new Schema<IUrl>(
  {
    originalUrl: { type: String, required: true },
    // `unique` already creates the index used by the redirect lookup.
    shortUrl: { type: String, required: true, unique: true },
    clicks: { type: Number, default: 0 },
    domain: { type: String },
    domainKey: { type: String },
    status: { type: String, enum: LINK_STATUSES, default: "active" },
    statusReason: { type: String },
    lastScannedAt: { type: Date },
  },
  { timestamps: true },
);

urlSchema.index({ createdAt: -1 });
// Domain-wide blocks: exact match or prefix regex ("^com\.evil\.") both use this index.
urlSchema.index({ domainKey: 1 });
// Re-scan job: oldest-scanned, non-blocked links first.
urlSchema.index({ status: 1, lastScannedAt: 1 });

export const Url = mongoose.model<IUrl>("Url", urlSchema);
