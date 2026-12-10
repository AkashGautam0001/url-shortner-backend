import mongoose, { Schema } from "mongoose";

/** How long raw click events are kept; the link's total click count is kept forever. */
export const CLICK_RETENTION_DAYS = 400;

export interface IClick {
  /** The Redis Stream entry id: a redelivered event has the same id, so it's stored once. */
  _id: string;
  shortUrl: string;
  ts: Date;
  bot: boolean;
  device: string;
  browser: string;
  os: string;
  referrer?: string;
  country?: string;
  /** Daily-rotating visitor hash (see ClickEvent.visitor). */
  visitor: string;
}

const clickSchema = new Schema<IClick>(
  {
    _id: { type: String, required: true },
    shortUrl: { type: String, required: true },
    ts: { type: Date, required: true },
    bot: { type: Boolean, required: true },
    device: { type: String, required: true },
    browser: { type: String, required: true },
    os: { type: String, required: true },
    referrer: { type: String },
    country: { type: String },
    visitor: { type: String, required: true },
  },
  { versionKey: false },
);

// Stats for one link over a time range: equality on shortUrl, then a ts range.
clickSchema.index({ shortUrl: 1, ts: 1 });
// Retention. Changing CLICK_RETENTION_DAYS later needs a collMod on the existing index.
clickSchema.index({ ts: 1 }, { expireAfterSeconds: CLICK_RETENTION_DAYS * 24 * 60 * 60 });

export const Click = mongoose.model<IClick>("Click", clickSchema);
