import { Router } from "express";
import * as SettingsController from "./settings.controller";

/** Mounted at /api/settings. Who may call each route is set in auth/rbac.rules.ts. */
const settingsRouter = Router();

// any signed-in user
settingsRouter.get("/get", SettingsController.getSettings);
// no token needed: the auth group for the sign-in and register screens
settingsRouter.get("/public/auth", SettingsController.getPublicSettings);
// SUPER_ADMIN only
settingsRouter.patch("/update", SettingsController.updateSettings);

export default settingsRouter;
