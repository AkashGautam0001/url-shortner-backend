import type { NextFunction, Request, Response } from "express";
import type { ZodError, ZodType } from "zod";

/** Client-safe summary of validation problems: field path + message only. */
const formatIssues = (error: ZodError) =>
  error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));

const validate =
  (source: "body" | "query" | "params", schema: ZodType) =>
  async (req: Request, res: Response, next: NextFunction) => {
    const result = await schema.safeParseAsync(req[source] ?? {});

    if (!result.success) {
      res.status(400).json({
        success: false,
        code: "BAD_REQUEST",
        message: `Invalid request ${source}`,
        errors: formatIssues(result.error),
      });
      return;
    }

    next();
  };

export const validateRequestBody = (schema: ZodType) => validate("body", schema);

export const validateQueryParams = (schema: ZodType) => validate("query", schema);

export const validateRouteParams = (schema: ZodType) => validate("params", schema);
