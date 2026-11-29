import { RunnerResponseSchema } from "@sentra/contracts";
import type { RunnerCommand, RunnerError, RunnerRequest, RunnerResponse } from "@sentra/contracts";
import type { StepExecutor } from "../browser/execute-step";
import type { SessionManager } from "../browser/session-manager";
import type { RunManager } from "../run/run-manager";
import { VerificationGate } from "../verify/baseline";
import { VerificationCoordinator } from "../verify/verify";
import { createBaselineCheckHandler } from "./baseline";
import { createCapacityCalibrateHandler } from "./capacity";
import {
  createDaemonStartHandler,
  createDaemonStatusHandler,
  createDaemonStopHandler,
} from "./daemon";
import type { DaemonControl } from "./daemon";
import { createMapHandler, createScenarioVisitedHandler } from "./map";
import { createMetricsHandler } from "./metrics";
import { createReportHandler } from "./report";
import { createTableHandler } from "./table";
import { createTriageRecordHandler } from "./triage";
import { createVisualCheckHandler } from "./visual";
import { createFixRecordHandler } from "./fix";
import { createPlanCompileHandler, createPlanRenderHandler, createPlanValidateHandler } from "./plan";
import { createPlanDecideHandler, createPlanPreviewHandler } from "./plan-preview";
import { createReproCheckHandler, createReproRunHandler } from "./repro";
import { createRunInitHandler } from "./run-init";
import { createRunEndHandler, createRunPhaseHandler, createRunRecoverHandler, createRunStopHandler } from "./run-end";
import { createScenarioRunHandler, ScenarioRunState } from "./scenario-run";
import { createSessionCloseHandler, createSessionOpenHandler } from "./session";
import { createStepHandler } from "./step";
import { createVerifyHandler, createVerifyRecordScenariosHandler } from "./verify";
import { createWorktreeCreateHandler } from "./worktree";

export type RequestFor<Command extends RunnerCommand> = Extract<RunnerRequest, { command: Command }>;
export type ResultFor<Command extends RunnerCommand> = Extract<
  RunnerResponse,
  { command: Command; ok: true }
>["result"];

export type HandlerOutcome<Result> = { ok: true; result: Result } | { ok: false; error: RunnerError };

/** A command module exports one of these; only this file registers it. */
export type CommandHandler<Command extends RunnerCommand> = (
  request: RequestFor<Command>,
) => Promise<HandlerOutcome<ResultFor<Command>>>;

interface RegisteredCommand {
  command: RunnerCommand;
  run(request: RunnerRequest): Promise<RunnerResponse>;
}

export interface RegistryDeps {
  sessions: SessionManager;
  runs: RunManager;
  daemon: DaemonControl;
  executor: StepExecutor;
}

function isRequestFor<Command extends RunnerCommand>(
  request: RunnerRequest,
  command: Command,
): request is RequestFor<Command> {
  return request.command === command;
}

function failureEnvelope({ command, code, message }: { command: RunnerCommand; code: string; message: string }): RunnerResponse {
  return RunnerResponseSchema.parse({ command, ok: false, error: { code, message } });
}

/**
 * Generic contract dispatch. Handlers are typed per command; results are re-validated against the
 * contract before they leave, so a handler cannot return a shape the contract does not define.
 */
export class CommandRegistry {
  private readonly commands = new Map<RunnerCommand, RegisteredCommand>();

  register<Command extends RunnerCommand>(command: Command, handler: CommandHandler<Command>): void {
    this.commands.set(command, {
      command,
      run: async (request) => {
        if (!isRequestFor(request, command)) {
          return failureEnvelope({ command, code: "internal-error", message: "request routed to the wrong handler" });
        }
        const outcome = await handler(request);
        const envelope = outcome.ok
          ? { command, ok: true, result: outcome.result }
          : { command, ok: false, error: outcome.error };
        const parsed = RunnerResponseSchema.safeParse(envelope);
        return parsed.success
          ? parsed.data
          : failureEnvelope({
              command,
              code: "invalid-response",
              message: `handler result does not match the contract: ${parsed.error.issues[0]?.message ?? "unknown"}`,
            });
      },
    });
  }

  has(command: RunnerCommand): boolean {
    return this.commands.has(command);
  }

  async dispatch(request: RunnerRequest): Promise<RunnerResponse> {
    const registered = this.commands.get(request.command);
    if (registered === undefined) {
      return failureEnvelope({
        command: request.command,
        code: "command-not-implemented",
        message: `${request.command} is not registered in this runner build`,
      });
    }
    try {
      return await registered.run(request);
    } catch (error) {
      return failureEnvelope({
        command: request.command,
        code: "internal-error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * The single place commands are registered. Team A alone edits this list; B and C send module paths
 * and contract command names. Commands absent here answer `command-not-implemented`.
 */
export function createCommandRegistry({ sessions, runs, daemon, executor }: RegistryDeps): CommandRegistry {
  const registry = new CommandRegistry();
  registry.register("daemon start", createDaemonStartHandler(daemon));
  registry.register("daemon stop", createDaemonStopHandler(daemon));
  registry.register("daemon status", createDaemonStatusHandler({ daemon, sessions }));
  registry.register("session open", createSessionOpenHandler({ sessions, runs }));
  registry.register("session close", createSessionCloseHandler({ sessions, runs }));
  registry.register("run init", createRunInitHandler(runs));
  registry.register("run phase", createRunPhaseHandler(runs));
  registry.register("run end", createRunEndHandler(runs));
  registry.register("run stop", createRunStopHandler(runs));
  registry.register("run recover", createRunRecoverHandler(runs));
  registry.register("capacity calibrate", createCapacityCalibrateHandler(runs));
  registry.register("step", createStepHandler({ sessions, runs, executor }));
  const scenarioRunState = new ScenarioRunState();
  registry.register("scenario run", createScenarioRunHandler({ sessions, runs, executor }, scenarioRunState));
  registry.register("visual check", createVisualCheckHandler({ sessions, runs, executor }, scenarioRunState));
  registry.register("map", createMapHandler({ runs, sessions, executor }));
  registry.register("scenario visited", createScenarioVisitedHandler(runs));
  registry.register("repro run", createReproRunHandler({ sessions, runs, executor }));
  registry.register("repro check", createReproCheckHandler({ sessions, runs, executor }));
  registry.register("worktree create", createWorktreeCreateHandler(runs));
  // One gate and one coordinator per daemon: the gate serializes baseline work and a whole verification, including awaiting-scenarios.
  const verificationDeps = { runs, sessions, executor, gate: new VerificationGate() };
  registry.register("baseline check", createBaselineCheckHandler(verificationDeps));
  const verificationCoordinator = new VerificationCoordinator(verificationDeps);
  registry.register("verify", createVerifyHandler(verificationCoordinator));
  registry.register("verify record-scenarios", createVerifyRecordScenariosHandler(verificationCoordinator));
  registry.register("plan validate", createPlanValidateHandler(runs));
  registry.register("plan render", createPlanRenderHandler(runs));
  registry.register("plan compile", createPlanCompileHandler(runs));
  registry.register("plan preview", createPlanPreviewHandler(runs));
  registry.register("plan decide", createPlanDecideHandler(runs));
  registry.register("fix record", createFixRecordHandler(runs));
  registry.register("triage record", createTriageRecordHandler(runs));
  registry.register("table", createTableHandler(runs));
  registry.register("metrics", createMetricsHandler(runs));
  registry.register("report", createReportHandler(runs));
  return registry;
}
