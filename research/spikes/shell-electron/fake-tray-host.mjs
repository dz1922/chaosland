// Minimal org.kde.StatusNotifierWatcher + host, standing in for a desktop panel on headless Linux.
// `node fake-tray-host.mjs` serves; `node fake-tray-host.mjs activate` clicks every registered item.
import dbus from "dbus-next";
import { appendFileSync, readFileSync } from "node:fs";

const LOG = process.env.TRAY_HOST_LOG ?? "evidence/tray-host.jsonl";
const log = (o) => appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...o }) + "\n");
const bus = dbus.sessionBus();

if (process.argv[2] === "activate") {
  const items = readFileSync(LOG, "utf8").trim().split("\n").map(JSON.parse).filter((l) => l.registered).map((l) => l.registered);
  const last = items.at(-1);
  const [service, path] = last.startsWith("/") ? [last.split("|")[0], last.split("|")[1]] : [last.split("/")[0], "/StatusNotifierItem"];
  // Chromium's exported object has no introspection data, so send the raw method call like a panel does.
  const call = (member, signature = "", body = []) => bus.call(new dbus.Message({ destination: service, path, interface: member.includes(".Properties") ? "org.freedesktop.DBus.Properties" : "org.kde.StatusNotifierItem", member: member.split(".").at(-1), signature, body }));
  const title = await call("org.freedesktop.DBus.Properties.Get", "ss", ["org.kde.StatusNotifierItem", "Title"]).then((m) => m.body[0].value, (e) => `err ${e.message}`);
  const reply = await call("Activate", "ii", [10, 10]).then(() => "ok", (e) => `err ${e.message}`);
  log({ activated: service, path, title, reply });
  console.log("activate", service, path, "title:", title, "reply:", reply);
  process.exit(0);
}

const { Interface } = dbus.interface;
class Watcher extends Interface {}
const items = [];
let watcher;
Object.defineProperty(Watcher.prototype, "RegisteredStatusNotifierItems", { get: () => items });
Object.defineProperty(Watcher.prototype, "IsStatusNotifierHostRegistered", { get: () => true });
Object.defineProperty(Watcher.prototype, "ProtocolVersion", { get: () => 0 });
Watcher.prototype.RegisterStatusNotifierItem = function (s) {
  // Spec: arg is a bus name or an object path; when a path, the sender is the service.
  const entry = s.startsWith("/") ? `${this.__sender}|${s}` : s;
  items.push(entry);
  log({ registered: entry });
  this.StatusNotifierItemRegistered(entry);
};
Watcher.prototype.RegisterStatusNotifierHost = function () {};
Watcher.prototype.StatusNotifierItemRegistered = function (s) { return s; };
Watcher.prototype.StatusNotifierHostRegistered = function () {};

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
  signals: {
    StatusNotifierItemRegistered: { signature: "s" },
    StatusNotifierHostRegistered: { signature: "" },
  },
});
watcher = new Watcher("org.kde.StatusNotifierWatcher");
bus.export("/StatusNotifierWatcher", watcher);
await bus.requestName("org.kde.StatusNotifierWatcher", 0);
log({ watcherUp: true });
