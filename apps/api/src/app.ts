import { Hono } from "hono";
import { loadRunFolderConfig } from "./run-folders/run-folder.config";
import { createRunFolderController } from "./run-folders/run-folder.controller";
import { RunFolderRepository } from "./run-folders/run-folder.repository";
import { RunFolderService } from "./run-folders/run-folder.service";

export function createApp(): Hono {
  const app = new Hono();

  app.get("/health", (c) => c.json({ status: "ok" }));
  // Runs are read from disk: GET /runs, /runs/:id, events and files answer from run folders.
  const { runsRoot } = loadRunFolderConfig({ env: process.env });
  app.route("/runs", createRunFolderController(new RunFolderService(new RunFolderRepository({ runsRoot }))));

  return app;
}
