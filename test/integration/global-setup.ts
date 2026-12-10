import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import type { TestProject } from "vitest/node";

/**
 * Starts throwaway MongoDB and Redis containers once for the whole
 * integration run and hands their addresses to the tests via provide().
 * Requires Docker.
 */

export const REDIS_TEST_PASSWORD = "integration-test";

let mongo: StartedTestContainer | undefined;
let redis: StartedTestContainer | undefined;

export async function setup(project: TestProject) {
  [mongo, redis] = await Promise.all([
    new GenericContainer("mongo:8.0")
      .withExposedPorts(27017)
      .withWaitStrategy(Wait.forLogMessage(/Waiting for connections/))
      .start(),
    new GenericContainer("redis:7.4-alpine")
      .withCommand(["redis-server", "--requirepass", REDIS_TEST_PASSWORD])
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
      .start(),
  ]);

  project.provide(
    "mongoUri",
    `mongodb://${mongo.getHost()}:${mongo.getMappedPort(27017)}/url-shortner-test`,
  );
  project.provide("redisHost", redis.getHost());
  project.provide("redisPort", redis.getMappedPort(6379));
  project.provide("redisPassword", REDIS_TEST_PASSWORD);
}

export async function teardown() {
  await Promise.all([mongo?.stop(), redis?.stop()]);
}

declare module "vitest" {
  export interface ProvidedContext {
    mongoUri: string;
    redisHost: string;
    redisPort: number;
    redisPassword: string;
  }
}
