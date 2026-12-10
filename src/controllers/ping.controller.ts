import type { Request, Response } from "express";

export const pingHandler = (_req: Request, res: Response): void => {
  res.status(200).json({ message: "pong" });
};
