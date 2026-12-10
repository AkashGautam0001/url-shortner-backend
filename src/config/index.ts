import dotenv from "dotenv";
import { parseEnv } from "./env.js";

dotenv.config({ quiet: true });

/**
 * Validated once at startup. An invalid environment throws here, before
 * the server opens any connection or port (fail fast).
 */
export const serverConfig = parseEnv(process.env);
