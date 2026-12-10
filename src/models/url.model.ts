import mongoose, { type Document, Schema, type Types } from "mongoose";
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
  /** Counter id behind a generated code; absent for custom aliases and older links. */
  seq?: number;
  /** After this the link answers 410. The document is kept (see below). */
  expiresAt?: Date;
  /** Turned off by its owner. */
  disabled?: boolean;
  /** Soft delete: the code stays taken forever. */
  deletedAt?: Date;
  /** User who created it; absent for anonymous links. */
  ownerId?: Types.ObjectId;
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
    seq: { type: Number },
    expiresAt: { type: Date },
    disabled: { type: Boolean },
    deletedAt: { type: Date },
    ownerId: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

// No TTL index on expiresAt on purpose: deleting an expired link would free its
// code, and someone could re-register a popular alias and inherit its traffic.

// Listing: newest first (_id order), optionally filtered by status or domain.
urlSchema.index({ status: 1, _id: -1 });
// Domain-wide blocks and domain filters: exact match or prefix regex
// ("^com\.evil\.") both use this index, already sorted for listing.
urlSchema.index({ domainKey: 1, _id: -1 });
// "My links", newest first. Sparse: anonymous links have no owner.
urlSchema.index({ ownerId: 1, _id: -1 }, { sparse: true });
// Re-scan job: oldest-scanned, non-blocked links first.
urlSchema.index({ status: 1, lastScannedAt: 1 });
// Counter recovery: highest seq in one index read. Sparse: aliases have none.
urlSchema.index({ seq: -1 }, { sparse: true });

export const Url = mongoose.model<IUrl>("Url", urlSchema);
