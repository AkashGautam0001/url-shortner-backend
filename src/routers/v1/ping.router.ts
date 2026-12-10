import express from "express";
import { pingHandler } from "../../controllers/ping.controller.js";

const pingRouter = express.Router();

// GET requests have no body, so there is nothing to validate here.
pingRouter.get("/", pingHandler);

export default pingRouter;
