import { beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { AccountService } from "../../src/services/account.service.js";
import { ForbiddenError, NotFoundError } from "../../src/utils/errors/app.error.js";
import { InMemoryAccountStore } from "../fakes/in-memory.js";

const KEY_FORMAT = /^ush_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/;

describe("AccountService", () => {
  let store: InMemoryAccountStore;
  let accounts: AccountService;

  beforeEach(() => {
    store = new InMemoryAccountStore();
    accounts = new AccountService(store);
  });

  const newUser = (email = "ada@example.com") => accounts.createUser({ email });

  describe("issuing keys", () => {
    it("returns a key in the documented format, with every scope, once", async () => {
      const { user, apiKey } = await newUser();

      expect(apiKey.apiKey).toMatch(KEY_FORMAT);
      expect(apiKey.prefix).toBe(apiKey.apiKey.slice(0, 16));
      expect(apiKey.scopes).toEqual(["links:read", "links:write", "keys:manage"]);
      expect(user).toMatchObject({ email: "ada@example.com", role: "user", status: "active" });
    });

    it("stores only the SHA-256 of the key, never the key itself", async () => {
      const { apiKey } = await newUser();
      const [stored] = store.keys.values();

      expect(stored.keyHash).toBe(createHash("sha256").update(apiKey.apiKey).digest("hex"));
      expect(JSON.stringify(stored)).not.toContain(apiKey.apiKey.slice(17));
    });

    it("never lists the secret", async () => {
      const { user, apiKey } = await newUser();
      const keys = await accounts.listKeys(user.id);

      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatchObject({ prefix: apiKey.prefix, name: "default", revokedAt: null });
      expect(JSON.stringify(keys)).not.toContain(apiKey.apiKey);
    });

    it("refuses to grant scopes the calling key doesn't have", async () => {
      const { user } = await newUser();
      const caller = { userId: user.id, scopes: ["links:read", "keys:manage"] as const };

      await expect(
        accounts.createKey(
          { ...caller, scopes: [...caller.scopes] },
          { name: "ci", scopes: ["links:write"] },
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        accounts.createKey(
          { ...caller, scopes: [...caller.scopes] },
          { name: "ro", scopes: ["links:read"] },
        ),
      ).resolves.toMatchObject({ name: "ro", scopes: ["links:read"] });
    });
  });

  describe("authenticate", () => {
    it("resolves a valid key to its user and scopes", async () => {
      const { user, apiKey } = await newUser();

      await expect(accounts.authenticate(apiKey.apiKey)).resolves.toMatchObject({
        kind: "user",
        user: { id: user.id },
        keyId: apiKey.id,
        scopes: apiKey.scopes,
      });
    });

    it.each([
      ["malformed", "ush_nope"],
      ["unknown lookup id", `ush_${"0".repeat(12)}_${"A".repeat(43)}`],
    ])("rejects a %s key", async (_name, key) => {
      await expect(accounts.authenticate(key)).resolves.toEqual({
        kind: "invalid",
        reason: "unknown",
      });
    });

    it("rejects a key whose secret part is wrong", async () => {
      const { apiKey } = await newUser();
      const tampered = apiKey.apiKey.slice(0, -1) + (apiKey.apiKey.endsWith("A") ? "B" : "A");

      await expect(accounts.authenticate(tampered)).resolves.toMatchObject({ kind: "invalid" });
    });

    it("rejects a revoked key, and only its owner can revoke it", async () => {
      const { user, apiKey } = await newUser();
      const other = await newUser("eve@example.com");

      await expect(accounts.revokeKey(other.user.id, apiKey.id)).rejects.toBeInstanceOf(
        NotFoundError,
      );
      await accounts.revokeKey(user.id, apiKey.id);

      await expect(accounts.authenticate(apiKey.apiKey)).resolves.toEqual({
        kind: "invalid",
        reason: "revoked",
      });
      await expect(accounts.revokeKey(user.id, apiKey.id)).rejects.toBeInstanceOf(NotFoundError);
    });

    it("rejects every key of a suspended user, and accepts them again on reactivation", async () => {
      const { user, apiKey } = await newUser();

      await accounts.setUserStatus(user.id, "suspended");
      await expect(accounts.authenticate(apiKey.apiKey)).resolves.toEqual({
        kind: "invalid",
        reason: "suspended",
      });

      await accounts.setUserStatus(user.id, "active");
      await expect(accounts.authenticate(apiKey.apiKey)).resolves.toMatchObject({ kind: "user" });
    });

    it("writes lastUsedAt at most once per minute", async () => {
      const { apiKey } = await newUser();

      for (let i = 0; i < 5; i++) await accounts.authenticate(apiKey.apiKey);
      await Promise.resolve();

      expect(store.touches).toBe(1);
      expect(store.keys.get(apiKey.id)?.lastUsedAt).toBeInstanceOf(Date);
    });
  });

  it("answers 404 for unknown users", async () => {
    await expect(accounts.getUser("0".repeat(24))).rejects.toBeInstanceOf(NotFoundError);
    await expect(accounts.setUserStatus("0".repeat(24), "suspended")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});
