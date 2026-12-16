import dbus from "dbus-next";

/**
 * Minimal org.kde.StatusNotifierWatcher, standing in for the desktop panel that a
 * headless Linux session lacks. Electron registers its tray icon here.
 */
export async function startStatusNotifierWatcher(): Promise<{ registered: string[]; close(): void }> {
  if (!process.env.DBUS_SESSION_BUS_ADDRESS) {
    throw new Error("no D-Bus session bus: run the smoke test through `pnpm smoke` (dbus-run-session)");
  }
  const registered: string[] = [];

  class Watcher extends dbus.interface.Interface {
    get RegisteredStatusNotifierItems(): string[] {
      return registered;
    }
    get IsStatusNotifierHostRegistered(): boolean {
      return true;
    }
    get ProtocolVersion(): number {
      return 0;
    }
    RegisterStatusNotifierItem(item: string): void {
      registered.push(item);
      this.StatusNotifierItemRegistered(item);
    }
    RegisterStatusNotifierHost(_host: string): void {}
    StatusNotifierItemRegistered(item: string): string {
      return item;
    }
  }
  Watcher.configureMembers({
    properties: {
      RegisteredStatusNotifierItems: { signature: "as", access: "read" },
      IsStatusNotifierHostRegistered: { signature: "b", access: "read" },
      ProtocolVersion: { signature: "i", access: "read" },
    },
    methods: {
      RegisterStatusNotifierItem: { inSignature: "s", outSignature: "" },
      RegisterStatusNotifierHost: { inSignature: "s", outSignature: "" },
    },
    signals: { StatusNotifierItemRegistered: { signature: "s" } },
  });

  const bus = dbus.sessionBus();
  bus.export("/StatusNotifierWatcher", new Watcher("org.kde.StatusNotifierWatcher"));
  await bus.requestName("org.kde.StatusNotifierWatcher", 0);
  return { registered, close: () => bus.disconnect() };
}
