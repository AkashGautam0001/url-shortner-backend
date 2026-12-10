import mongoose, { Schema } from "mongoose";

export interface IBlockedDomain {
  /** Normalised domain; blocks the domain and all its subdomains. */
  domain: string;
  reason: string;
  createdAt: Date;
}

const blockedDomainSchema = new Schema<IBlockedDomain>(
  {
    domain: { type: String, required: true, unique: true },
    reason: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

export const BlockedDomain = mongoose.model<IBlockedDomain>("BlockedDomain", blockedDomainSchema);

export const REPORT_REASONS = ["phishing", "malware", "spam", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
export type ReportStatus = "open" | "resolved";

export interface IAbuseReport {
  shortUrl: string;
  reason: ReportReason;
  details?: string;
  /** Keyed HMAC of the reporter's IP: lets us count distinct reporters without storing IPs. */
  reporterHash: string;
  status: ReportStatus;
  createdAt: Date;
}

const abuseReportSchema = new Schema<IAbuseReport>(
  {
    shortUrl: { type: String, required: true },
    reason: { type: String, enum: REPORT_REASONS, required: true },
    details: { type: String, maxlength: 500 },
    reporterHash: { type: String, required: true },
    status: { type: String, enum: ["open", "resolved"], default: "open" },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

// One report per reporter per link: repeat reports can't inflate the count.
abuseReportSchema.index({ shortUrl: 1, reporterHash: 1 }, { unique: true });
abuseReportSchema.index({ status: 1, createdAt: -1 });

export const AbuseReport = mongoose.model<IAbuseReport>("AbuseReport", abuseReportSchema);
