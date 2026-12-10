import z from "zod";
import { API_KEY_SCOPES, USER_ROLES, USER_STATUSES } from "../models/account.model.js";

const objectId = z.string().regex(/^[0-9a-f]{24}$/, "Invalid id");

export const createUserSchema = z.object({
  email: z.email().max(254).toLowerCase(),
  name: z.string().trim().min(1).max(100).optional(),
  role: z.enum(USER_ROLES).default("user"),
  linksPerDay: z.number().int().min(1).max(1_000_000).optional(),
});

export const userRefSchema = z.object({ userId: objectId });

export const setUserStatusSchema = z.object({
  userId: objectId,
  status: z.enum(USER_STATUSES),
});

export const createKeySchema = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: z
    .array(z.enum(API_KEY_SCOPES))
    .min(1)
    .transform((scopes) => [...new Set(scopes)]),
});

export const revokeKeySchema = z.object({ keyId: objectId });
