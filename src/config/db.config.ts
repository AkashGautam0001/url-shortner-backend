import mongoose from "mongoose";
import { serverConfig } from "./index.js";
import logger from "./logger.config.js";

// If MongoDB drops mid-flight, fail queries after 2s instead of queueing them
// for the 10s default, so requests error quickly rather than hanging.
mongoose.set("bufferTimeoutMS", 2_000);

mongoose.connection.on("disconnected", () => logger.warn("MongoDB disconnected"));
mongoose.connection.on("reconnected", () => logger.info("MongoDB reconnected"));
mongoose.connection.on("error", (error: Error) =>
  logger.error("MongoDB connection error", { message: error.message }),
);

/**
 * Connects to MongoDB. Throws if the server can't be reached within
 * serverSelectionTimeoutMS, so startup fails fast instead of serving errors.
 */
export async function connectDB(uri: string = serverConfig.MONGO_URI): Promise<void> {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5_000 });
  logger.info("Connected to MongoDB");
}

export async function disconnectDB(): Promise<void> {
  await mongoose.disconnect();
  logger.info("Disconnected from MongoDB");
}

/** Readiness probe: round-trips a ping to the server. */
export async function pingDB(): Promise<void> {
  const db = mongoose.connection.db;
  if (mongoose.connection.readyState !== mongoose.ConnectionStates.connected || !db) {
    throw new Error("MongoDB is not connected");
  }
  await db.admin().ping();
}
