import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import type { Currency, SafeError } from "@chaosland/kernel";
import type { InstrumentId } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import {
  doubleToDecimalText,
  encodeGetAccList,
  encodeOpenDFrame,
  OPEND_MAX_BODY_BYTES,
  OPEND_READONLY_PROTO_IDS,
  OpenDFrameDecoder,
  OpenDProtocolError,
  ProtoMessage,
  ProtoWriter,
} from "../src/adapters/futu-opend-protocol.js";
import { guardedGetJson } from "../src/adapters/shared.js";
import {
  auditConnectorReadOnly,
  createFutuOpenDConnector,
  describeConnectorError,
  InMemorySecretStore,
  OutboundBlockedError,
  OutboundNetworkGuard,
  type PriceQuoteRequest,
  type ReadOnlyConnector,
  SecretRedactor,
} from "../src/index.js";

// Every account number, holding and amount below is made up.

type Request = { readonly protoId: number; readonly c2s: ProtoMessage; readonly raw: Buffer };
type Answer = Buffer | "silent" | "hang-up";
type Handler = (req: Request) => Answer;

/** `Response { retType = 1, retMsg = 2, s2c = 4 }` */
const ok = (build: (s2c: ProtoWriter) => void) => new ProtoWriter().varint(1, 0).message(4, build).finish();
const refuse = (retMsg: string, retType = -1) => new ProtoWriter().varint(1, retType).string(2, retMsg).finish();

/** A frame written by hand, so a mistake in the product's own encoder cannot hide itself. */
function rawFrame(input: {
  protoId: number;
  serial: number;
  body: Buffer;
  magic?: string;
  format?: number;
  version?: number;
  length?: number;
  sha?: Buffer;
}): Buffer {
  const head = Buffer.alloc(44);
  head.write(input.magic ?? "FT", 0, "latin1");
  head.writeUInt32LE(input.protoId, 2);
  head[6] = input.format ?? 0;
  head[7] = input.version ?? 0;
  head.writeUInt32LE(input.serial, 8);
  head.writeUInt32LE(input.length ?? input.body.length, 12);
  (input.sha ?? createHash("sha1").update(input.body).digest()).copy(head, 16);
  return Buffer.concat([head, input.body]);
}

const initOk: Handler = () =>
  ok((w) => w.varint(1, 1013).varint(2, 90000001n).varint(3, 7n).string(4, "0123456789abcdef").varint(5, 10));

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** A local stand-in for OpenD speaking the real binary protocol. */
async function startOpenD(handlers: Readonly<Record<number, Handler>>, transform?: (frame: Buffer, req: Request) => Buffer[]) {
  const requests: Request[] = [];
  const sockets = new Set<Socket>();
  const problems: string[] = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 44) {
        const length = buffered.readUInt32LE(12);
        if (buffered.length < 44 + length) return;
        const raw = buffered.subarray(0, 44 + length);
        const body = raw.subarray(44);
        buffered = buffered.subarray(44 + length);
        if (raw.toString("latin1", 0, 2) !== "FT") problems.push("magic");
        if (!createHash("sha1").update(body).digest().equals(raw.subarray(16, 36))) problems.push("sha1");
        if (!raw.subarray(36, 44).equals(Buffer.alloc(8))) problems.push("reserved");
        const req = { protoId: raw.readUInt32LE(2), c2s: new ProtoMessage(body).message(1) as ProtoMessage, raw };
        requests.push(req);
        const answer = handlers[req.protoId]?.(req) ?? "silent";
        if (answer === "silent") continue;
        if (answer === "hang-up") {
          socket.destroy();
          return;
        }
        const frame = rawFrame({ protoId: req.protoId, serial: raw.readUInt32LE(8), body: answer });
        for (const part of transform?.(frame, req) ?? [frame]) socket.write(part);
      }
    });
  });
  const port = await listen(server);
  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port, requests, sockets, problems, protoIds: () => requests.map((r) => r.protoId) };
}

type LiveConnector = ReadOnlyConnector & Required<Pick<ReadOnlyConnector, "fetchHoldings" | "fetchPrices">>;

function connect(
  port: number,
  extra: { timeoutMs?: number; token?: string; guard?: OutboundNetworkGuard; redactor?: SecretRedactor } = {},
) {
  const guard = extra.guard ?? new OutboundNetworkGuard({ allowLoopback: true, allowedOrigins: [`tcp://127.0.0.1:${port}`] });
  const secretStore = new InMemorySecretStore();
  if (extra.token) void secretStore.set("opend:token", extra.token);
  const connector = createFutuOpenDConnector({
    id: 4,
    port,
    networkGuard: guard,
    ...(extra.redactor ? { redactor: extra.redactor } : {}),
    ...(extra.token ? { secretStore, tokenRef: "opend:token" } : {}),
    timeoutMs: extra.timeoutMs ?? 2000,
  });
  return { connector: connector as LiveConnector, guard };
}

const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i += 1) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
};

/** Trd_Common.TrdAcc */
type Acc = { env?: number; id: bigint; markets: number[]; card?: string; status?: number; type?: number };
const accList =
  (accounts: readonly Acc[]): Handler =>
  () =>
    ok((w) => {
      for (const a of accounts) {
        w.message(1, (m) => {
          m.varint(1, a.env ?? 1).varint(2, a.id);
          for (const market of a.markets) m.varint(3, market);
          m.varint(4, a.type ?? 2).varint(6, 1);
          if (a.card) m.string(8, a.card);
          m.varint(9, a.status ?? 0);
        });
      }
    });

/** Trd_Common.Position */
type Pos = {
  code: string;
  name?: string;
  qty: number;
  price: number;
  val: number;
  sec?: number;
  ccy?: number;
  trd?: number;
  side?: number;
  avg?: number;
};
const position = (w: ProtoWriter, p: Pos) =>
  w.message(2, (m) => {
    m.varint(1, 1n)
      .varint(2, p.side ?? 0)
      .string(3, p.code)
      .string(4, p.name ?? p.code);
    m.double(5, p.qty).double(6, Math.abs(p.qty)).double(7, p.price).double(8, 999).double(9, p.val).double(10, 0);
    if (p.sec !== undefined) m.varint(12, p.sec);
    if (p.ccy !== undefined) m.varint(30, p.ccy);
    if (p.trd !== undefined) m.varint(31, p.trd);
    if (p.avg !== undefined) m.double(33, p.avg);
  });

const header = (req: Request) => {
  const h = req.c2s.message(1) as ProtoMessage;
  return { env: h.int32(1), id: h.uint64(2), market: h.int32(3) };
};

/** Trd_Common.Funds */
const funds = (input: { total: number; cash: number; ccy?: number; list?: readonly [number, number][] }) =>
  ok((w) =>
    w
      .message(1, (h) => h.varint(1, 1))
      .message(2, (f) => {
        f.double(1, 0).double(2, input.total).double(3, input.cash).double(4, 0).double(5, 0).double(6, 0).double(7, 0);
        if (input.ccy !== undefined) f.varint(8, input.ccy);
        for (const [ccy, cash] of input.list ?? []) f.message(15, (c) => c.varint(1, ccy).double(2, cash));
      }),
  );

const REAL_ACCOUNT = accList([{ id: 281756455980000001n, markets: [1, 2] }]);

const quoteRequest = (
  id: number,
  symbol: string,
  market: "HK" | "US" | "CN",
  currency: string,
  extra = {},
): PriceQuoteRequest => ({
  instrumentId: id as InstrumentId,
  symbol,
  market,
  currency: currency as Currency,
  instrumentClass: "equity",
  ...extra,
});

describe("OpenD binary protocol", () => {
  it("writes the exact 44-byte header and protobuf body", () => {
    const frame = encodeOpenDFrame(2001, 5, encodeGetAccList());
    // Request { c2s { userID: 0, trdCategory: 1, needGeneralSecAccount: true } }
    expect(frame.subarray(44).toString("hex")).toBe("0a06080010011801");
    const sha = createHash("sha1").update(Buffer.from("0a06080010011801", "hex")).digest("hex");
    expect(frame.subarray(0, 44).toString("hex")).toBe(`4654d107000000000500000008000000${sha}0000000000000000`);
  });

  it("strictly refuses every message outside the read-only list, in both directions", () => {
    expect([...OPEND_READONLY_PROTO_IDS].sort((a, b) => a - b)).toEqual([1001, 1004, 2001, 2101, 2102, 3004, 3203]);
    // Unlock, place order, modify order, order lists, pushes, subscribing, and nonsense.
    for (const protoId of [2005, 2008, 2202, 2205, 2201, 2221, 1003, 3001, 0, -1, 1001.5]) {
      expect(() => encodeOpenDFrame(protoId, 1, Buffer.alloc(0)), String(protoId)).toThrow(OpenDProtocolError);
    }
    for (const protoId of [2005, 2202, 2205, 2208, 1003, 0]) {
      expect(() => new OpenDFrameDecoder().push(rawFrame({ protoId, serial: 1, body: Buffer.alloc(0) }))).toThrow(/白名单/);
    }
  });

  it("reassembles split and joined frames", () => {
    const one = rawFrame({ protoId: 1001, serial: 1, body: Buffer.from("first") });
    const two = rawFrame({ protoId: 2001, serial: 2, body: Buffer.from("second") });
    const empty = rawFrame({ protoId: 1004, serial: 3, body: Buffer.alloc(0) });
    const stream = Buffer.concat([one, two, empty]);
    for (const size of [1, 7, 44, 60, stream.length]) {
      const decoder = new OpenDFrameDecoder();
      const frames = [];
      for (let i = 0; i < stream.length; i += size) frames.push(...decoder.push(Buffer.from(stream.subarray(i, i + size))));
      expect(frames.map((f) => [f.protoId, f.serialNo, f.body.toString()])).toEqual([
        [1001, 1, "first"],
        [2001, 2, "second"],
        [1004, 3, ""],
      ]);
    }
  });

  it("refuses malformed, tampered and oversized frames", () => {
    const base = { protoId: 1001, serial: 1, body: Buffer.from("abc") };
    const push = (over: Partial<Parameters<typeof rawFrame>[0]>) => () =>
      new OpenDFrameDecoder().push(rawFrame({ ...base, ...over }));
    expect(push({})).not.toThrow();
    expect(push({ magic: "HT" })).toThrow(OpenDProtocolError);
    expect(push({ format: 1 })).toThrow(/数据格式/);
    expect(push({ version: 1 })).toThrow(/协议版本/);
    expect(push({ sha: Buffer.alloc(20) })).toThrow(/校验/);
    // Judged on the header alone: none of the announced body has to arrive first.
    expect(push({ body: Buffer.alloc(0), length: OPEND_MAX_BODY_BYTES + 1 })).toThrow(/过大/);
    expect(push({ body: Buffer.alloc(0), length: OPEND_MAX_BODY_BYTES })).not.toThrow();
    expect(() => encodeOpenDFrame(1001, 1, Buffer.alloc(OPEND_MAX_BODY_BYTES + 1))).toThrow(/过大/);
  });

  it("reads protobuf values without losing precision and refuses broken ones", () => {
    const m = new ProtoMessage(
      new ProtoWriter().varint(1, -1).varint(2, 18446744073709551615n).double(3, 0.1).string(4, "腾讯").finish(),
    );
    expect(m.int32(1)).toBe(-1);
    expect(m.uint64(2)).toBe(18446744073709551615n);
    expect(m.double(3)).toBe(0.1);
    expect(m.string(4)).toBe("腾讯");
    expect(m.int32(9)).toBeUndefined();
    expect(() => m.double(1)).toThrow(OpenDProtocolError);
    expect(() => m.string(1)).toThrow(OpenDProtocolError);
    // Repeated numbers one by one and packed.
    expect(new ProtoMessage(new ProtoWriter().varint(3, 1).varint(3, 113).finish()).int32s(3)).toEqual([1, 113]);
    expect(new ProtoMessage(new ProtoWriter().bytes(3, Buffer.from([1, 0x96, 0x01])).finish()).int32s(3)).toEqual([1, 150]);
    for (const hex of ["08", "0affffffff0f00", "0b", "00", "09000000", `08${"ff".repeat(11)}`]) {
      expect(() => new ProtoMessage(Buffer.from(hex, "hex")), hex).toThrow(OpenDProtocolError);
    }
  });

  it("turns numbers into plain exact decimal text", () => {
    expect([0, -0, 200, 388.6, 0.1 + 0.2, -12.5].map(doubleToDecimalText)).toEqual([
      "0",
      "0",
      "200",
      "388.6",
      "0.30000000000000004",
      "-12.5",
    ]);
    expect([1e-7, -2.5e-8, 1e21, 1.234e22].map(doubleToDecimalText)).toEqual([
      "0.0000001",
      "-0.000000025",
      "1000000000000000000000",
      "12340000000000000000000",
    ]);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) expect(() => doubleToDecimalText(bad)).toThrow(OpenDProtocolError);
  });
});

describe("OpenD live connector", () => {
  it("speaks the binary protocol by default and keeps the HTTP variant only on request", () => {
    const { connector, guard } = connect(11111);
    expect(connector.transportMode).toBe("live");
    expect(connector.allowedOrigins).toEqual(["tcp://127.0.0.1:11111"]);
    expect(connector.capabilities).toEqual(["holdings", "prices"]);
    expect(auditConnectorReadOnly(connector).violations).toEqual([]);
    const base = { id: 4, port: 11111, networkGuard: guard };
    expect(createFutuOpenDConnector({ ...base, protocol: "http" }).transportMode).toBe("replay");
    expect(createFutuOpenDConnector({ ...base, transportMode: "replay" }).transportMode).toBe("replay");
    expect(() => createFutuOpenDConnector({ ...base, transportMode: "live", protocol: "http" })).toThrow();
    expect(() => createFutuOpenDConnector({ ...base, transportMode: "replay", protocol: "tcp" })).toThrow();
  });

  it("probes with a handshake and the account list, then hangs up", async () => {
    // The answers arrive in small pieces, as they may over a real connection.
    const openD = await startOpenD({ 1001: initOk, 2001: REAL_ACCOUNT }, (frame) => [
      frame.subarray(0, 10),
      frame.subarray(10, 50),
      frame.subarray(50),
    ]);
    const { connector, guard } = connect(openD.port, { token: "made-up-credential" });
    const probe = await connector.probe();
    expect(probe).toMatchObject({ ok: true, kind: "futu-opend", capabilities: ["holdings", "prices"] });
    // Nothing tells us what the account may do: never claimed to be confirmed read-only.
    expect(probe.permissionAudit.status).toBe("unverified");
    expect(probe.permissionAudit.warnings[0]?.message).toContain("没有下单功能");
    expect(openD.problems).toEqual([]);
    expect(openD.protoIds()).toEqual([1001, 2001]);
    const init = openD.requests[0]?.c2s as ProtoMessage;
    expect(init.string(2)).toBe("chaosland");
    expect(init.int32(3)).toBe(0); // no pushes
    expect(init.int32(4)).toBe(-1); // no encryption
    expect(init.string(8)).toBeUndefined(); // InitConnect.C2S only defines fields 1..6
    expect(guard.getLogs()).toMatchObject([{ method: "TCP", origin: `tcp://127.0.0.1:${openD.port}`, allowed: true }]);
    await waitFor(() => openD.sockets.size === 0);
  });

  it("reads several real accounts across markets, leaving out simulated and closed ones", async () => {
    const GENERAL = 281756455980000001n;
    const HK_ONLY = 281756455980000002n;
    const openD = await startOpenD({
      1001: initOk,
      2001: accList([
        { id: GENERAL, markets: [1, 2, 4, 113], card: "1001000011118831" },
        { id: HK_ONLY, markets: [1], type: 1 },
        { id: 555n, env: 0, markets: [1] },
        { id: 666n, markets: [2], status: 1 },
      ]),
      2102: (req) =>
        header(req).id === GENERAL
          ? ok((w) => {
              position(w, {
                code: "00700",
                name: "腾讯控股",
                qty: 200,
                price: 388.6,
                val: 77720,
                sec: 1,
                ccy: 1,
                trd: 1,
                avg: 320.123456,
              });
              position(w, {
                code: "AAPL",
                name: "苹果",
                qty: 0.12345,
                price: 200.1,
                val: 24.7,
                sec: 2,
                ccy: 2,
                trd: 2,
                avg: 180,
              });
              position(w, { code: "TSLA", qty: 3, price: 250, val: 750, sec: 2, ccy: 2, trd: 2, side: 1, avg: 260 });
              position(w, { code: "AAPL270115C200000", qty: 2, price: 10, val: 2000, sec: 2, ccy: 2, trd: 2 });
              position(w, { code: "600519", name: "贵州茅台", qty: 100, price: 1500, val: 150000, sec: 31, ccy: 3, trd: 4 });
              position(w, { code: "300750", qty: 10, price: 200, val: 2000, sec: 32, ccy: 3, trd: 4 });
              position(w, { code: "HK0000123456", name: "货币基金", qty: 5, price: 10, val: 50, sec: 1, ccy: 1, trd: 113 });
              position(w, { code: "D05", qty: 1, price: 40, val: 40, sec: 41, ccy: 5, trd: 6 });
              position(w, { code: "MSFT", qty: 0, price: 400, val: 0, sec: 2, ccy: 2, trd: 2 });
            })
          : ok((w) => {
              // An older account: neither currency nor listing market is given.
              position(w, { code: "02318", qty: 500, price: 50, val: 25000 });
            }),
      2101: (req) =>
        header(req).id === GENERAL
          ? funds({
              total: 123456.78,
              cash: 999,
              ccy: 2,
              list: [
                [1, 8000.5],
                [2, -350.25],
                [3, 60],
                [4, 0],
              ],
            })
          : funds({ total: 25100, cash: 100 }),
    });
    const { connector } = connect(openD.port);
    const { accounts } = await connector.fetchHoldings();

    expect(accounts.map((a) => [a.externalKey, a.status, a.maskedNumber, a.label])).toEqual([
      [String(GENERAL), "ok", "****8831", "富途证券（香港）保证金账户（尾号 8831）"],
      [String(HK_ONLY), "ok", "****0002", "富途证券（香港）现金账户（尾号 0002）"],
    ]);
    const lines = accounts[0]?.lines ?? [];
    const summary = lines.map((l) => [
      l.rawKey,
      l.symbol,
      l.instrumentClass,
      l.venue,
      l.market,
      l.currency,
      l.qty,
      l.reportedValue?.amount,
    ]);
    expect(summary).toEqual([
      ["HK.00700", "0700.HK", "equity", "HKEX", "HK", "HKD", "200", "77720"],
      ["US.AAPL", "AAPL", "equity", "US", "US", "USD", "0.12345", "24.7"],
      ["US.TSLA", "TSLA", "equity", "US", "US", "USD", "-3", "-750"],
      ["US.AAPL270115C200000", "AAPL270115C200000", "other", "US", "US", "USD", "2", "2000"],
      ["SH.600519", "600519.SS", "equity", "SSE", "CN", "CNY", "100", "150000"],
      ["SZ.300750", "300750.SZ", "equity", "SZSE", "CN", "CNY", "10", "2000"],
      ["HK.HK0000123456", "HK0000123456", "fund", "HKEX", "HK", "HKD", "5", "50"],
      ["SG.D05", "D05", "equity", "SG", "OTHER", "SGD", "1", "40"],
      ["opend:CASH:HKD", "HKD", "cash", "", "HK", "HKD", "8000.5", "8000.5"],
      ["opend:CASH:USD", "USD", "cash", "", "US", "USD", "-350.25", "-350.25"],
      ["opend:CASH:CNY", "CNY", "cash", "", "CN", "CNY", "60", "60"],
    ]);
    expect(lines[0]).toMatchObject({
      bucket: "securities",
      rawName: "腾讯控股",
      availableQty: "200",
      costBasis: { amount: "320.123456", currency: "HKD" },
      reportedPrice: { amount: "388.6", currency: "HKD" },
    });
    // Short: nothing to sell. Option: its price is per share, so only the total value is kept.
    expect(lines[2]?.availableQty).toBeNull();
    expect(lines[3]?.reportedPrice).toBeNull();
    expect(accounts[0]?.reportedTotal).toEqual({ amount: "123456.78", currency: "USD" });

    expect(accounts[1]?.lines.map((l) => [l.symbol, l.currency, l.qty, l.bucket])).toEqual([
      ["2318.HK", "HKD", "500", "securities"],
      ["HKD", "HKD", "100", "cash"],
    ]);

    // Only the two real accounts were ever asked about, always as real accounts and with one of their own markets.
    expect(openD.protoIds()).toEqual([1001, 2001, 2102, 2101, 2102, 2101]);
    expect(openD.requests.slice(2).map(header)).toEqual([
      { env: 1, id: GENERAL, market: 1 },
      { env: 1, id: GENERAL, market: 1 },
      { env: 1, id: HK_ONLY, market: 1 },
      { env: 1, id: HK_ONLY, market: 1 },
    ]);
    expect(openD.problems).toEqual([]);
    await waitFor(() => openD.sockets.size === 0);
  });

  it("marks what could not be read instead of dropping it, and never guesses a currency", async () => {
    const openD = await startOpenD({
      1001: initOk,
      2001: accList([
        { id: 1001n, markets: [1, 2] },
        { id: 1002n, markets: [1, 2] },
        { id: 1003n, markets: [2] },
      ]),
      2102: (req) =>
        header(req).id === 1001n
          ? refuse("查询过于频繁")
          : header(req).id === 1002n
            ? ok((w) => position(w, { code: "AAPL", qty: 1, price: 1, val: 1, sec: 2, ccy: 2 }))
            : refuse("无权限"),
      // 1002 may hold several currencies but does not say which one this is.
      2101: (req) =>
        header(req).id === 1001n
          ? funds({ total: 5, cash: 5, ccy: 2 })
          : header(req).id === 1002n
            ? funds({ total: 6, cash: 5 })
            : refuse("无权限"),
    });
    const { accounts } = await connect(openD.port).connector.fetchHoldings();
    expect(accounts.map((a) => [a.status, a.lines.map((l) => l.symbol), a.missing?.map((m) => m.bucket)])).toEqual([
      ["partial", ["USD"], ["securities"]],
      ["partial", ["AAPL"], ["cash"]],
      ["failed", [], undefined],
    ]);
    expect(accounts[0]?.missing?.[0]?.error.message).toBe("OpenD 没有接受请求：查询过于频繁");
    expect(accounts[2]?.error?.message).toBe("OpenD 没有接受请求：无权限");
  });

  it("reads security snapshots (3203) with their own time without subscribing and leaves out what has no usable price", async () => {
    const snap = (w: ProtoWriter, market: number, code: string, price: number, time: string, stamp?: number) =>
      w.message(1, (snapshot) => {
        snapshot.message(1, (basic) => {
          basic.message(1, (s) => s.varint(1, market).string(2, code));
          // Distinct high(8)/open(9)/low(10)/lastClose(11)/curPrice(12) so any protobuf tag swap fails loudly.
          basic
            .varint(2, 3)
            .varint(3, 0)
            .string(4, "2004-06-16")
            .varint(5, 1)
            .double(6, 0.01)
            .string(7, time)
            .double(8, price + 15.5)
            .double(9, price - 3.2)
            .double(10, Math.max(0, price - 7.1))
            .double(11, price - 1.4)
            .double(12, price);
          if (stamp !== undefined) basic.double(17, stamp);
        });
      });
    const openD = await startOpenD({
      1001: initOk,
      3203: () =>
        ok((w) => {
          snap(w, 1, "00700", 388.6, "2026-01-05 16:00:00", 1767600000.5);
          snap(w, 11, "AAPL", 200.1, "2026-07-06 16:00:00");
          snap(w, 21, "600519", 1500, "2026-01-05 15:00:00");
          snap(w, 11, "ZERO", 0, "2026-01-05 16:00:00", 1767600000);
          snap(w, 11, "NOTIME", 9, "");
        }),
    });
    const { connector } = connect(openD.port);
    const result = await connector.fetchPrices([
      quoteRequest(1, "0700.HK", "HK", "HKD"),
      quoteRequest(2, "AAPL", "US", "USD"),
      quoteRequest(3, "600519.SS", "CN", "CNY"),
      quoteRequest(4, "ZERO", "US", "USD"),
      quoteRequest(5, "NOTIME", "US", "USD"),
      quoteRequest(6, "ABSENT", "US", "USD"),
      quoteRequest(7, "HKD", "HK", "HKD", { instrumentClass: "cash" }),
      quoteRequest(8, "AAPL270115C200000", "US", "USD", { instrumentClass: "other" }),
    ]);
    expect(result.quotes.map((q) => [q.instrumentId, q.asOf, q.price.amount, q.price.currency, q.adjusted])).toEqual([
      [1, "2026-01-05T08:00:00.500Z", "388.6", "HKD", false],
      [2, "2026-07-06T20:00:00.000Z", "200.1", "USD", false], // New York summer time
      [3, "2026-01-05T07:00:00.000Z", "1500", "CNY", false],
    ]);
    expect(result.missingInstrumentIds).toEqual([4, 5, 6, 7, 8]);
    expect(openD.protoIds()).toEqual([1001, 3203]);
    const asked = openD.requests[1]?.c2s.messages(1).map((s) => [s.int32(1), s.string(2)]);
    expect(asked?.slice(0, 3)).toEqual([
      [1, "00700"],
      [11, "AAPL"],
      [21, "600519"],
    ]);

    // Nothing OpenD could price: it is not even contacted.
    const before = openD.requests.length;
    const none = await connector.fetchPrices([quoteRequest(7, "HKD", "HK", "HKD", { instrumentClass: "cash" })]);
    expect(none.missingInstrumentIds).toEqual([7]);
    expect(openD.requests.length).toBe(before);
  });

  it("[R1 F5] preserves cashInfoList on multi-market GetFunds with omitted Funds.currency and isolates single-position conversion errors", async () => {
    const openD = await startOpenD({
      1001: initOk,
      2001: accList([{ id: 2001n, markets: [1, 2, 4] }]),
      2102: () =>
        ok((w) => {
          position(w, { code: "AAPL", name: "Apple", qty: 5, price: 200, val: 1000, sec: 2 });
          // Bad position with unknown secMarket (999) and unknown currency (999)
          position(w, { code: "EXOTIC", name: "Exotic", qty: 1, price: 10, val: 10, sec: 999, ccy: 999 });
        }),
      // Multi-market GetFunds with omitted top-level currency, but valid cashInfoList rows
      2101: () =>
        funds({
          total: 8000,
          cash: 0,
          list: [
            [1, 5000],
            [2, 1000],
          ],
        }),
    });
    const { accounts } = await connect(openD.port).connector.fetchHoldings();
    expect(accounts).toHaveLength(1);
    const acc = accounts[0];
    if (!acc) throw new Error("missing account");
    expect(acc.status).toBe("partial");
    expect(acc.reportedTotal).toBeNull();
    expect(acc.lines.map((l) => [l.symbol, l.qty, l.currency])).toEqual([
      ["AAPL", "5", "USD"],
      ["HKD", "5000", "HKD"],
      ["USD", "1000", "USD"],
    ]);
    expect(acc.missing?.map((m) => m.bucket)).toEqual(["securities"]);
  });

  it("[R1 F8] ignores unsolicited inbound Notify (1003, serialNo=0) frames without aborting probe, while keeping outbound 1003 forbidden", async () => {
    const openD = await startOpenD({ 1001: initOk, 2001: REAL_ACCOUNT }, (frame) => {
      // Prepend a server-initiated Notify (1003, serialNo = 0) frame before the normal response.
      const notify = rawFrame({ protoId: 1003, serial: 0, body: Buffer.from("0801", "hex") });
      return [notify, frame];
    });
    const probe = await connect(openD.port).connector.probe();
    expect(probe.ok).toBe(true);
    expect(openD.protoIds()).toEqual([1001, 2001]);
    // Outbound 1003 and inbound 1003 with non-zero serialNo remain strictly rejected.
    expect(() => encodeOpenDFrame(1003, 0, Buffer.alloc(0))).toThrow(OpenDProtocolError);
    expect(() => new OpenDFrameDecoder().push(rawFrame({ protoId: 1003, serial: 1, body: Buffer.alloc(0) }))).toThrow(/白名单/);
  });

  it("explains that quotes were refused (e.g. no market permission) and points to another price source", async () => {
    const openD = await startOpenD({ 1001: initOk, 3203: () => refuse("没有行情权限") });
    const failure = await connect(openD.port)
      .connector.fetchPrices([quoteRequest(1, "AAPL", "US", "USD")])
      .catch((e) => e.safeError);
    expect(failure.code).toBe("price-fetch-failed");
    expect(describeConnectorError(failure).reason).toContain("OpenD 没有返回行情：没有行情权限");
    expect(describeConnectorError(failure).remediation).toContain("Twelve Data");
    // Subscribing is never attempted.
    expect(openD.protoIds()).toEqual([1001, 3203]);
  });
});

describe("OpenD failures are explained in plain Chinese", () => {
  it("connection refused", async () => {
    const server = createServer();
    const port = await listen(server);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const probe = await connect(port).connector.probe();
    expect(probe.ok).toBe(false);
    expect(probe.error).toMatchObject({ code: "network-error", message: `连不上 127.0.0.1:${port}` });
    expect(probe.remediation).toContain("请确认已打开富途牛牛 / moomoo OpenD 并在软件里完成登录");
    expect(describeConnectorError(probe.error as SafeError).remediation).toBe(probe.remediation);
  });

  it("a port that accepts the connection but never answers", async () => {
    const openD = await startOpenD({});
    const started = Date.now();
    const probe = await connect(openD.port, { timeoutMs: 100 }).connector.probe();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(probe.error).toMatchObject({ code: "connector-timeout", message: `连接 127.0.0.1:${openD.port} 超时（0.1秒）` });
    expect(probe.remediation).toContain("请检查 OpenD 是否运行及地址端口是否正确");
    await waitFor(() => openD.sockets.size === 0);
  });

  it("silence after the handshake fails the whole read", async () => {
    const openD = await startOpenD({ 1001: initOk, 2001: REAL_ACCOUNT });
    const error = await connect(openD.port, { timeoutMs: 100 })
      .connector.fetchHoldings()
      .catch((e) => e.safeError);
    expect(error).toMatchObject({ code: "connector-timeout", message: "OpenD 超过 0.1 秒没有返回数据" });
    await waitFor(() => openD.sockets.size === 0);
  });

  it("a refusal shows OpenD's own words without secrets, long numbers or control characters", async () => {
    const redactor = new SecretRedactor();
    const secret = "made-up-credential";
    const openD = await startOpenD({
      1001: () => refuse(`请先登录\u0007 ${secret} 账号 281756455980000001 ${"长".repeat(400)}`),
    });
    const probe = await connect(openD.port, { token: secret, redactor }).connector.probe();
    expect(probe.error?.code).toBe("connector-error");
    expect(probe.error?.message).toMatch(/^OpenD 没有接受请求：请先登录 /);
    expect(probe.error?.message).not.toContain(secret);
    expect(probe.error?.message).not.toContain("281756455980000001");
    expect(probe.error?.message.length).toBeLessThan(160);
    expect(describeConnectorError(probe.error as SafeError).remediation).toContain("重新登录");
    // No text at all: the result code is still shown.
    const mute = await startOpenD({ 1001: () => refuse("", -400) });
    expect((await connect(mute.port).connector.probe()).error?.message).toBe("OpenD 没有接受请求：代码 -400");
  });

  it("only simulated accounts, or none", async () => {
    const simulated = await startOpenD({ 1001: initOk, 2001: accList([{ id: 1n, env: 0, markets: [1] }]) });
    const { connector } = connect(simulated.port);
    const probe = await connector.probe();
    expect(probe.ok).toBe(false);
    expect(describeConnectorError(probe.error as SafeError).reason).toContain("只有模拟账户");
    await expect(connector.fetchHoldings()).rejects.toThrow("只有模拟账户");
    const none = await startOpenD({ 1001: initOk, 2001: accList([]) });
    expect((await connect(none.port).connector.probe()).error?.message).toContain("没有找到任何账户");
  });

  it("something else is listening on the port, or the answer is damaged", async () => {
    const http = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", () => socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"));
    });
    const port = await listen(http);
    cleanups.push(() => new Promise<void>((resolve) => http.close(() => resolve())));
    const wrong = await connect(port).connector.probe();
    expect(wrong.error).toMatchObject({ code: "parse-error", message: `读不懂 127.0.0.1:${port} 返回的内容` });
    expect(wrong.remediation).toContain("11111");

    const damage: readonly ((frame: Buffer) => Buffer)[] = [
      // One flipped body byte (checksum), an answer to a question never asked, an order message, an endless body.
      (f) => Buffer.from(f.map((b, i) => (i === 46 ? b ^ 1 : b))),
      (f) => Buffer.from(f.map((b, i) => (i === 8 ? b + 1 : b))),
      (f) => rawFrame({ protoId: 2202, serial: f.readUInt32LE(8), body: f.subarray(44) }),
      (f) => rawFrame({ protoId: 1001, serial: f.readUInt32LE(8), body: Buffer.alloc(0), length: 0xffffffff }),
    ];
    for (const spoil of damage) {
      const openD = await startOpenD({ 1001: initOk, 2001: REAL_ACCOUNT }, (frame) => [spoil(frame)]);
      expect((await connect(openD.port).connector.probe()).error?.code).toBe("parse-error");
      await waitFor(() => openD.sockets.size === 0);
    }
  });

  it("OpenD hangs up", async () => {
    const openD = await startOpenD({ 1001: () => "hang-up" });
    expect((await connect(openD.port).connector.probe()).error?.message).toBe(`127.0.0.1:${openD.port} 中途断开了连接`);
  });

  it("stopping from outside ends the read at once and closes the connection", async () => {
    const openD = await startOpenD({ 1001: initOk });
    const { connector } = connect(openD.port, { timeoutMs: 30_000 });
    const stop = new AbortController();
    const reading = connector.fetchHoldings(stop.signal).catch((e) => e.safeError);
    await waitFor(() => openD.requests.length === 2);
    stop.abort();
    expect(await reading).toMatchObject({ message: "已停止读取 OpenD" });
    await waitFor(() => openD.sockets.size === 0);
    // Already stopped: not even connected.
    expect(await connector.fetchHoldings(stop.signal).catch((e) => e.safeError.message)).toBe("已停止读取 OpenD");
    expect(openD.requests).toHaveLength(2);
  });

  it("keeps a long conversation alive", async () => {
    let answerPositions: (() => void) | null = null;
    const openD = await startOpenD({
      1001: () => ok((w) => w.varint(1, 1013).varint(2, 1n).varint(3, 7n).string(4, "0123456789abcdef").varint(5, 1)),
      1004: () => {
        answerPositions?.();
        return ok((w) => w.varint(1, 1767600000));
      },
      2001: () => "silent",
    });
    const stop = new AbortController();
    const alive = new Promise<void>((resolve) => {
      answerPositions = resolve;
    });
    const reading = connect(openD.port, { timeoutMs: 5000 })
      .connector.fetchHoldings(stop.signal)
      .catch(() => {});
    await alive;
    expect(openD.protoIds()).toEqual([1001, 2001, 1004]);
    stop.abort();
    await reading;
  });
});

describe("direct local connections stay inside the network guard", () => {
  it("opens only the configured address on this machine and logs every attempt", async () => {
    const openD = await startOpenD({ 1001: initOk, 2001: REAL_ACCOUNT });
    const other = new OutboundNetworkGuard({ allowLoopback: true, allowedOrigins: ["tcp://127.0.0.1:11112"] });
    const blocked = await connect(openD.port, { guard: other }).connector.probe();
    expect(blocked.error).toMatchObject({ code: "permission-denied" });
    expect(blocked.error?.message).toContain("白名单");
    expect(other.getLogs()).toMatchObject([{ method: "TCP", allowed: false }]);

    const noLoopback = new OutboundNetworkGuard({ allowLoopback: false });
    expect(() => noLoopback.allowOrigin(`tcp://127.0.0.1:${openD.port}`)).toThrow(OutboundBlockedError);
    expect((await connect(openD.port, { guard: noLoopback }).connector.probe()).error?.code).toBe("permission-denied");
    // The HTTP address of the same port does not open it either.
    const httpOnly = new OutboundNetworkGuard({ allowLoopback: true, allowedOrigins: [`http://127.0.0.1:${openD.port}`] });
    expect((await connect(openD.port, { guard: httpOnly }).connector.probe()).error?.code).toBe("permission-denied");
    expect(openD.requests).toHaveLength(0);

    const guard = new OutboundNetworkGuard({ allowLoopback: true });
    for (const bad of [
      "tcp://192.168.1.5:11111",
      "tcp://example.com:11111",
      "tcp://127.0.0.1",
      "tcp://a@127.0.0.1:1",
      "tcp://127.0.0.1:1/x",
    ]) {
      expect(() => guard.allowOrigin(bad), bad).toThrow(OutboundBlockedError);
    }
    expect(() => guard.openLocalTcp("192.168.1.5", 11111)).toThrow(OutboundBlockedError);
    expect(() => guard.openLocalTcp("127.0.0.1", 70000)).toThrow(OutboundBlockedError);
    await expect(guard.fetch("tcp://127.0.0.1:11111")).rejects.toThrow(OutboundBlockedError);
    expect(() => createFutuOpenDConnector({ id: 4, host: "example.com", port: 11111, networkGuard: guard })).toThrow(
      OutboundBlockedError,
    );
  });
});

describe("HTTP sources never wait forever", () => {
  async function stallingServer(sendHeaders: boolean) {
    const server = createHttpServer((_req, res) => {
      if (sendHeaders) {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"half":');
      }
    });
    const port = await listen(server);
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const origin = `http://127.0.0.1:${port}`;
    return { url: new URL(origin), guard: new OutboundNetworkGuard({ allowLoopback: true, allowedOrigins: [origin] }) };
  }

  it("reports a timeout whether the answer never starts or never ends, and still obeys the caller", async () => {
    for (const sendHeaders of [false, true]) {
      const { url, guard } = await stallingServer(sendHeaders);
      const res = await guardedGetJson(guard, url, { connectorId: 1, connectorKind: "okx", timeoutMs: 100 });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("connector-timeout");
        expect(describeConnectorError(res.error).reason).toBe("连接超时");
      }
    }
    const { url, guard } = await stallingServer(false);
    const stop = new AbortController();
    const pending = guardedGetJson(guard, url, { connectorId: 1, connectorKind: "okx", signal: stop.signal });
    stop.abort();
    expect((await pending).ok).toBe(false);
  });

  it("classifies HTTP 401, 403, 429, 504, and 500 responses cleanly without leaking details", async () => {
    const cases: readonly [number, string, string][] = [
      [401, "auth-expired", "密钥已过期"],
      [403, "permission-denied", "权限不足"],
      [429, "connector-rate-limited", "频率"],
      [504, "connector-timeout", "连接超时"],
      [500, "connector-http-500", "HTTP 500"],
    ];
    for (const [status, expectedCode, expectedReason] of cases) {
      const server = createHttpServer((_req, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `status-${status}` }));
      });
      const port = await listen(server);
      cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      });
      const origin = `http://127.0.0.1:${port}`;
      const guard = new OutboundNetworkGuard({ allowLoopback: true, allowedOrigins: [origin] });
      const res = await guardedGetJson(guard, new URL(origin), { connectorId: 1, connectorKind: "okx", timeoutMs: 2000 });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe(expectedCode);
        expect(describeConnectorError(res.error).reason).toContain(expectedReason);
      }
    }
  });

  it("routes Shenzhen A-share symbols to QotMarket_CNSZ_Security (22) and Shanghai to CNSH (21)", async () => {
    const requestedMarkets: number[] = [];
    const openD = await startOpenD({
      1001: initOk,
      3203: (req) => {
        for (const sec of req.c2s.messages(1)) {
          const market = sec.int32(1);
          if (market !== undefined) requestedMarkets.push(market);
        }
        return ok((w) =>
          w
            .message(1, (snap) =>
              snap.message(1, (b) =>
                b
                  .message(1, (s) => s.varint(1, 22).string(2, "000001"))
                  .string(7, "2026-06-17 15:00:00")
                  .double(12, 11.25)
                  .double(17, 1781679600),
              ),
            )
            .message(1, (snap) =>
              snap.message(1, (b) =>
                b
                  .message(1, (s) => s.varint(1, 21).string(2, "600519"))
                  .string(7, "2026-06-17 15:00:00")
                  .double(12, 1520.0)
                  .double(17, 1781679600),
              ),
            ),
        );
      },
    });
    const { quotes } = await connect(openD.port).connector.fetchPrices([
      quoteRequest(1, "000001", "CN", "CNY"),
      quoteRequest(2, "600519", "CN", "CNY"),
    ]);
    expect(requestedMarkets).toEqual([22, 21]);
    expect(quotes.map((q) => [q.instrumentId, q.price.amount, q.price.currency])).toEqual([
      [1, "11.25", "CNY"],
      [2, "1520", "CNY"],
    ]);
  });
});
