import { inject } from "vitest";

// Runs before each integration test file is imported, so src/config
// reads these values when it builds serverConfig and the Redis client.
process.env.MONGO_URI = inject("mongoUri");
process.env.REDIS_HOST = inject("redisHost");
process.env.REDIS_PORT = String(inject("redisPort"));
process.env.REDIS_USERNAME = "default";
process.env.REDIS_PASSWORD = inject("redisPassword");
process.env.REDIS_COUNTER_KEY = "test:counter";
