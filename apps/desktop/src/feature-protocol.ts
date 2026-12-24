import { HostCommandError, MAX_RESPONSE_FRAME_BYTES, requestSocket } from "@chaosland/host/protocol";

// P7 feature commands. Reader commands run in the read-only `chaosland-reader`; writer commands run in the sole
// writer `chaosland-host`. Main maps each renderer channel to exactly one command below (fixed allow-list).

export const FEATURE_READER_COMMANDS = [
  "chat.list",
  "chat.get",
  "notes.list",
  "notes.changes",
  "notes.get",
  "notes.ref",
  "notes.history",
  "notes.diff",
  "screenshot.accounts",
  "advisor.candidates",
  "advisor.masters",
  "advisor.lynch",
  "advisor.reports",
  "advisor.report",
  "advisor.latestScheduledReport",
  "advisor.tasks",
  "sources.list",
] as const;

export const FEATURE_WRITER_COMMANDS = [
  "chat.create",
  "chat.append",
  "chat.updateAction",
  "chat.delete",
  "notes.health",
  "notes.save",
  "notes.restore",
  "notes.archive",
  "notes.unarchive",
  "notes.suggest",
  "notes.converse",
  "notes.applyDraft",
  "notes.proposals",
  "notes.proposal.accept",
  "notes.proposal.reject",
  "screenshot.create",
  "screenshot.setAccount",
  "screenshot.text",
  "screenshot.view",
  "screenshot.sample",
  "screenshot.file",
  "screenshot.reanalyze",
  "screenshot.manual",
  "screenshot.imagePreview",
  "screenshot.finishImage",
  "screenshot.removeImage",
  "screenshot.confirmInstrument",
  "screenshot.confirmRow",
  "screenshot.acceptChecks",
  "screenshot.edit",
  "screenshot.previewCorrection",
  "screenshot.applyCorrection",
  "screenshot.discard",
  "screenshot.commit",
  "advisor.providers",
  "advisor.ask",
  "advisor.evaluateMaster",
  "advisor.saveLynch",
  "advisor.saveMaster",
  "advisor.tasks.add",
  "advisor.tasks.toggle",
  "advisor.tasks.delete",
  "advisor.tasks.run",
  "sources.add",
  "sources.futuAuthStart",
  "sources.futuAuthComplete",
  "sources.futuAuthCancel",
  "sources.test",
  "sources.remove",
] as const;

export type FeatureReaderCommand = (typeof FEATURE_READER_COMMANDS)[number];
export type FeatureWriterCommand = (typeof FEATURE_WRITER_COMMANDS)[number];

export type FeatureRoute = {
  readonly target: "reader" | "host";
  readonly cmd: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
};

/** Largest question length accepted by chat composer, advisor.ask, chat history, and AI bridge. */
export const MAX_CHAT_QUESTION_LENGTH = 4000;

/** Largest answer a command may send back (a screenshot preview carries the picture itself). */
export const MAX_IMAGE_RESPONSE_BYTES = 30 * 1024 * 1024;
/** Largest request the writer accepts (a dropped screenshot travels as its bytes, at most 20 MB). */
export const MAX_HOST_REQUEST_BYTES = 30 * 1024 * 1024;

/**
 * How long one local-assistant turn may take in total (start, handshake, session, answer), per kind of request. The
 * writer stops the assistant process when its budget runs out; the window always waits a margin longer, so the
 * assistant is never left running after the window gave up.
 */
export const ASSISTANT_TURN_BUDGET_MS = Object.freeze({
  ask: 120_000,
  evaluateMaster: 120_000,
  suggest: 120_000,
  converseThesis: 120_000,
  transcribe: 90_000,
  transcribeText: 60_000,
});
/** Extra time the window waits on top of an assistant turn budget (the fallback answer and the reply travel). */
export const ASSISTANT_OUTER_MARGIN_MS = 15_000;

export function hostTimeout(cmd: string): number {
  if (cmd === "chat.updateAction") return hostTimeout("notes.suggest") + 5000;
  if (cmd === "advisor.ask") return ASSISTANT_TURN_BUDGET_MS.ask + ASSISTANT_OUTER_MARGIN_MS;
  if (cmd === "advisor.evaluateMaster") return ASSISTANT_TURN_BUDGET_MS.evaluateMaster + ASSISTANT_OUTER_MARGIN_MS;
  if (cmd === "notes.suggest") return ASSISTANT_TURN_BUDGET_MS.suggest + ASSISTANT_OUTER_MARGIN_MS;
  if (cmd === "notes.converse") return ASSISTANT_TURN_BUDGET_MS.converseThesis + ASSISTANT_OUTER_MARGIN_MS;
  if (cmd === "screenshot.file" || cmd === "screenshot.reanalyze")
    return ASSISTANT_TURN_BUDGET_MS.transcribe + ASSISTANT_OUTER_MARGIN_MS;
  if (cmd === "screenshot.text") return ASSISTANT_TURN_BUDGET_MS.transcribeText + ASSISTANT_OUTER_MARGIN_MS;
  if (cmd === "sources.futuAuthComplete") return 310_000;
  if (cmd.startsWith("sources.") || cmd === "advisor.tasks.run") return 60_000;
  return 20_000;
}

/** Renderer channel → command. Channels are the only way the renderer can reach these commands. */
export const FEATURE_CHANNELS: Readonly<Record<string, FeatureRoute>> = {
  ...Object.fromEntries(
    FEATURE_READER_COMMANDS.map((cmd) => [
      `feature:reader:${cmd}`,
      { target: "reader" as const, cmd, timeoutMs: 15_000, maxResponseBytes: MAX_RESPONSE_FRAME_BYTES },
    ]),
  ),
  ...Object.fromEntries(
    FEATURE_WRITER_COMMANDS.map((cmd) => [
      `feature:host:${cmd}`,
      {
        target: "host" as const,
        cmd,
        timeoutMs: hostTimeout(cmd),
        maxResponseBytes: cmd === "screenshot.imagePreview" ? MAX_IMAGE_RESPONSE_BYTES : MAX_RESPONSE_FRAME_BYTES,
      },
    ]),
  ),
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
  );
}

export function requestFeature(
  socketPath: string,
  cmd: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  authToken: string,
  maxResponseBytes: number = MAX_RESPONSE_FRAME_BYTES,
): Promise<Record<string, unknown>> {
  return requestSocket(socketPath, cmd, {
    params,
    authToken,
    timeoutMs,
    maxFrameBytes: maxResponseBytes,
    validate: (result) => {
      if (!isPlainObject(result)) throw new HostCommandError("failed", `malformed ${cmd}`);
      return result;
    },
  });
}
