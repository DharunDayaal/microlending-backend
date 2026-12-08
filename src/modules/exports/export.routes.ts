import { Router } from "express";
import * as C from "./export.controller";

const exportRouter = Router();
exportRouter.post("/", C.createExport);
exportRouter.get("/", C.listExports);
exportRouter.get("/:id", C.getExport);

export const exportWorkerRouter = Router();
exportWorkerRouter.use(C.requireWorkerSecret);
exportWorkerRouter.post("/run", C.runWorker);
exportWorkerRouter.post("/cleanup", C.runCleanup);

export default exportRouter;
