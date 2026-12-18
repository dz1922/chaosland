import { HostCommandError, MAX_RESPONSE_FRAME_BYTES, requestSocket } from "@chaosland/host/protocol";

// P7 feature commands. Reader commands run in the read-only `chaosland-reader`; writer commands run in the sole
// writer `chaosland-host`. Main maps each renderer channel to exactly one command below (fixed allow-list).

export const FEATURE_READER_COMMANDS = [
  "notes.list",
  "notes.get",
  "notes.history",
  "notes.diff",
  "screenshot.accounts",
  "advisor.providers",
  "advisor.candidates",
  "advisor.lynch",
  "advisor.ask",
  "advisor.reports",
  "advisor.report",
  "advisor.tasks",
  "sources.list",
] as const;

export const FEATURE_WRITER_COMMANDS = [
  "notes.health",
  "notes.save",
  "notes.restore",
  "notes.archive",
  "notes.suggest",
  "notes.proposals",
  "notes.proposal.accept",
  "notes.proposal.reject",
  "screenshot.create",
  "screenshot.view",
  "screenshot.sample",
  "screenshot.file",
  "screenshot.manual",
  "screenshot.confirmInstrument",
  "screenshot.confirmRow",
  "screenshot.acceptChecks",
  "screenshot.edit",
  "screenshot.previewCorrection",
  "screenshot.applyCorrection",
  "screenshot.discard",
  "screenshot.commit",
  "advisor.saveLynch",
  "advisor.tasks.add",
  "advisor.tasks.toggle",
  "advisor.tasks.delete",
  "advisor.tasks.run",
  "sources.add",
  "sources.test",
  "sources.remove",
] as const;

export type FeatureReaderCommand = (typeof FEATURE_READER_COMMANDS)[number];
export type FeatureWriterCommand = (typeof FEATURE_WRITER_COMMANDS)[number];

/** Renderer channel → command. Channels are the only way the renderer can reach these commands. */
export const FEATURE_CHANNELS: Readonly<
  Record<string, { readonly target: "reader" | "host"; readonly cmd: string; readonly timeoutMs: number }>
> = {
  ...Object.fromEntries(
    FEATURE_READER_COMMANDS.map((cmd) => [
      `feature:reader:${cmd}`,
      { target: "reader" as const, cmd, timeoutMs: cmd === "advisor.providers" ? 20_000 : 15_000 },
    ]),
  ),
  ...Object.fromEntries(
    FEATURE_WRITER_COMMANDS.map((cmd) => [
      `feature:host:${cmd}`,
      { target: "host" as const, cmd, timeoutMs: cmd.startsWith("sources.") || cmd === "advisor.tasks.run" ? 45_000 : 20_000 },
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
): Promise<Record<string, unknown>> {
  return requestSocket(socketPath, cmd, {
    params,
    authToken,
    timeoutMs,
    maxFrameBytes: MAX_RESPONSE_FRAME_BYTES,
    validate: (result) => {
      if (!isPlainObject(result)) throw new HostCommandError("failed", `malformed ${cmd}`);
      return result;
    },
  });
}
