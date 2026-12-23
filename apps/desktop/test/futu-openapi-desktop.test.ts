import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemorySecretStore } from "@chaosland/connectors";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONNECTOR_KIND_INFO,
  CONNECTOR_KINDS,
  ConnectorHostService,
  demoProbeFactory,
  readSources,
} from "../src/connector-service.js";
import { createHostFeatureHandlers } from "../src/feature-handlers.js";
import { FEATURE_WRITER_COMMANDS, hostTimeout } from "../src/feature-protocol.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-futu-desktop-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("desktop futu-openapi integration", () => {
  it("lists futu-openapi first as the recommended cloud read-only source with V17 plain Chinese text", () => {
    expect(CONNECTOR_KINDS[0]).toBe("futu-openapi");
    const info = CONNECTOR_KIND_INFO["futu-openapi"];
    expect(info.needsOAuth).toBe(true);
    expect(info.needsHost).toBe(false);
    expect(info.fields).toEqual([]);
    const visibleText = `${info.label} ${info.description}`;
    for (const jargon of ["OAuth", "PKCE", "Token", "REST", "HTTP", "API", "OpenD", "localhost", "Keychain"]) {
      expect(visibleText).not.toContain(jargon);
    }
  });

  it("registers the 3 futu OAuth writer commands with extended completion timeout", () => {
    expect(FEATURE_WRITER_COMMANDS).toContain("sources.futuAuthStart");
    expect(FEATURE_WRITER_COMMANDS).toContain("sources.futuAuthComplete");
    expect(FEATURE_WRITER_COMMANDS).toContain("sources.futuAuthCancel");
    expect(hostTimeout("sources.futuAuthComplete")).toBeGreaterThanOrEqual(300_000);
  });

  it("completes demo browser auth, marks canReauth, supports in-place re-auth, and cancels cleanly", async () => {
    const dir = makeTempDir();
    const connectorsFile = join(dir, "connectors.json");
    const secretStore = new InMemorySecretStore();
    const service = new ConnectorHostService({
      mode: "demo",
      connectorsFile,
      secretStore,
      probeFactory: demoProbeFactory,
      timeZone: "Asia/Shanghai",
    });

    const start = await service.startFutuOAuth();
    expect(start.immediate).toBe(true);
    expect(start.authorizeUrl).toBeUndefined();
    expect(start.authSessionId).toMatch(/^[0-9a-f-]{36}$/i);

    const completed = await service.completeFutuOAuth({
      authSessionId: start.authSessionId,
      name: "我的富途云端",
    });
    expect(completed.saved).toBe(true);
    expect(completed.probe.ok).toBe(true);
    expect(completed.probe.dangerous).toBe(false);
    const added = completed.sources.sources.find((s) => s.name === "我的富途云端");
    expect(added).toBeDefined();
    expect(added?.kind).toBe("futu-openapi");
    expect(added?.canReauth).toBe(true);

    // Secrets must never appear in connectors.json.
    const rawFile = readFileSync(connectorsFile, "utf8");
    expect(rawFile).not.toContain("demo-futu-token");

    // In-place re-authorization updates the existing record without creating a duplicate.
    const start2 = await service.startFutuOAuth();
    const addedId = added?.id;
    expect(addedId).toBeDefined();
    const reauthed = await service.completeFutuOAuth({
      authSessionId: start2.authSessionId,
      ...(addedId !== undefined ? { sourceId: addedId } : {}),
    });
    expect(reauthed.saved).toBe(true);
    expect(reauthed.sources.sources).toHaveLength(1);
    expect(reauthed.sources.sources[0]?.id).toBe(added?.id);
    expect(readSources(connectorsFile)).toHaveLength(1);

    // Cancelling an active session prevents subsequent completion.
    const start3 = await service.startFutuOAuth();
    const cancelRes = await service.cancelFutuOAuth(start3.authSessionId);
    expect(cancelRes.cancelled).toBe(true);
    await expect(service.completeFutuOAuth({ authSessionId: start3.authSessionId })).rejects.toThrow(/已失效或已取消/);
  });

  it("wires sources.futuAuthStart/Complete/Cancel through host feature handlers and triggers onSourcesChanged", async () => {
    const dir = makeTempDir();
    const connectorsFile = join(dir, "connectors.json");
    const secretStore = new InMemorySecretStore();
    const connectors = new ConnectorHostService({
      mode: "demo",
      connectorsFile,
      secretStore,
      probeFactory: demoProbeFactory,
      timeZone: "Asia/Shanghai",
    });

    const changedModes: string[] = [];
    const handlers = createHostFeatureHandlers({
      getServices: async () =>
        ({
          mode: "demo",
          connectors,
        }) as never,
      onSourcesChanged: (mode) => changedModes.push(mode),
      stubProviders: true,
      timeZone: "Asia/Shanghai",
    });

    const start = (await handlers["sources.futuAuthStart"]?.({ mode: "demo" })) as {
      authSessionId: string;
      immediate: boolean;
    };
    expect(start.immediate).toBe(true);

    const complete = (await handlers["sources.futuAuthComplete"]?.({
      mode: "demo",
      authSessionId: start.authSessionId,
      name: "富途一键授权",
    })) as { saved: boolean; sources: { sources: Array<{ id: number; kind: string }> } };
    expect(complete.saved).toBe(true);
    expect(complete.sources.sources[0]?.kind).toBe("futu-openapi");
    expect(changedModes).toEqual(["demo"]);

    const cancel = (await handlers["sources.futuAuthCancel"]?.({ mode: "demo" })) as { cancelled: boolean };
    expect(cancel.cancelled).toBe(false);
  });
});
