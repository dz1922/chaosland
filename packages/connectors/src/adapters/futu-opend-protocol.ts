import { createHash } from "node:crypto";

// Wire format of the local Futu / moomoo OpenD program: a 44-byte little-endian header followed by a protobuf (proto2)
// body. Field numbers follow the .proto files shipped with the official SDK (futu-api 10.13). Only the read-only
// messages below exist here; there is deliberately no way to encode anything else.

export const OPEND_PROTO = {
  InitConnect: 1001,
  KeepAlive: 1004,
  GetAccList: 2001,
  GetFunds: 2101,
  GetPositionList: 2102,
  GetBasicQot: 3004,
  GetSecuritySnapshot: 3203,
} as const;

export type OpenDProtoId = (typeof OPEND_PROTO)[keyof typeof OPEND_PROTO];

/** Unsolicited server-initiated Notify push (serialNo === 0); strictly inbound-only and never sent outbound. */
export const OPEND_INBOUND_NOTIFY_PROTO_ID = 1003 as const;

/** The complete list of messages that may be sent or matched to requests. Unlocking, ordering and transfers are not on it. */
export const OPEND_READONLY_PROTO_IDS: ReadonlySet<number> = new Set(Object.values(OPEND_PROTO));

export const OPEND_HEADER_BYTES = 44;
export const OPEND_MAX_BODY_BYTES = 16 * 1024 * 1024;
const FORMAT_PROTOBUF = 0;
const PROTOCOL_VERSION = 0;

export class OpenDProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenDProtocolError";
  }
}

function assertReadOnlyProtoId(protoId: number): asserts protoId is OpenDProtoId {
  if (!OPEND_READONLY_PROTO_IDS.has(protoId)) {
    throw new OpenDProtocolError(`协议 ${protoId} 不在只读白名单内，已拒绝`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Frames

export type OpenDInboundProtoId = OpenDProtoId | typeof OPEND_INBOUND_NOTIFY_PROTO_ID;

export type OpenDFrame = { readonly protoId: OpenDInboundProtoId; readonly serialNo: number; readonly body: Buffer };

function sha1(body: Uint8Array): Buffer {
  return createHash("sha1").update(body).digest();
}

export function encodeOpenDFrame(protoId: number, serialNo: number, body: Uint8Array): Buffer {
  assertReadOnlyProtoId(protoId);
  if (body.length > OPEND_MAX_BODY_BYTES) throw new OpenDProtocolError("请求内容过大");
  const frame = Buffer.alloc(OPEND_HEADER_BYTES + body.length);
  frame.write("FT", 0, "latin1");
  frame.writeUInt32LE(protoId, 2);
  frame.writeUInt8(FORMAT_PROTOBUF, 6);
  frame.writeUInt8(PROTOCOL_VERSION, 7);
  frame.writeUInt32LE(serialNo, 8);
  frame.writeUInt32LE(body.length, 12);
  sha1(body).copy(frame, 16);
  // Bytes 36-43 are reserved and stay zero.
  frame.set(body, OPEND_HEADER_BYTES);
  return frame;
}

/**
 * Splits a byte stream into checked frames. The header is judged as soon as its 44 bytes are in, so a foreign service
 * or an absurd length is refused before anything of its body is kept.
 */
export class OpenDFrameDecoder {
  #chunks: Buffer[] = [];
  #size = 0;
  #header: {
    readonly protoId: OpenDInboundProtoId;
    readonly serialNo: number;
    readonly length: number;
    readonly sha: Buffer;
  } | null = null;

  push(chunk: Buffer): OpenDFrame[] {
    this.#chunks.push(chunk);
    this.#size += chunk.length;
    const frames: OpenDFrame[] = [];
    for (;;) {
      if (this.#header === null) {
        if (this.#size < OPEND_HEADER_BYTES) return frames;
        this.#header = parseHeader(this.#take(OPEND_HEADER_BYTES));
      }
      const { protoId, serialNo, length, sha } = this.#header;
      if (this.#size < length) return frames;
      const body = this.#take(length);
      this.#header = null;
      if (!sha1(body).equals(sha)) throw new OpenDProtocolError("数据校验不通过");
      frames.push({ protoId, serialNo, body });
    }
  }

  #take(count: number): Buffer {
    const all = this.#chunks.length === 1 && this.#chunks[0] ? this.#chunks[0] : Buffer.concat(this.#chunks, this.#size);
    const rest = all.subarray(count);
    this.#chunks = rest.length > 0 ? [rest] : [];
    this.#size = rest.length;
    return all.subarray(0, count);
  }
}

function parseHeader(header: Buffer) {
  if (header.toString("latin1", 0, 2) !== "FT") throw new OpenDProtocolError("不是 OpenD 的数据头");
  const rawProtoId = header.readUInt32LE(2);
  const serialNo = header.readUInt32LE(8);
  let protoId: OpenDInboundProtoId;
  if (rawProtoId === OPEND_INBOUND_NOTIFY_PROTO_ID && serialNo === 0) {
    protoId = OPEND_INBOUND_NOTIFY_PROTO_ID;
  } else {
    assertReadOnlyProtoId(rawProtoId);
    protoId = rawProtoId;
  }
  if (header.readUInt8(6) !== FORMAT_PROTOBUF) throw new OpenDProtocolError("不支持的数据格式");
  if (header.readUInt8(7) !== PROTOCOL_VERSION) throw new OpenDProtocolError("不支持的协议版本");
  const length = header.readUInt32LE(12);
  if (length > OPEND_MAX_BODY_BYTES) throw new OpenDProtocolError("返回内容过大");
  return { protoId, serialNo, length, sha: Buffer.from(header.subarray(16, 36)) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Protobuf wire format

export class ProtoWriter {
  readonly #parts: Buffer[] = [];

  /** int32 / int64 / uint64 / bool / enum. Negative values take the ten-byte form protobuf prescribes. */
  varint(field: number, value: number | bigint | boolean): this {
    this.#raw(BigInt(field) << 3n);
    this.#raw(BigInt.asUintN(64, BigInt(value)));
    return this;
  }

  double(field: number, value: number): this {
    this.#raw((BigInt(field) << 3n) | 1n);
    const buf = Buffer.alloc(8);
    buf.writeDoubleLE(value);
    this.#parts.push(buf);
    return this;
  }

  bytes(field: number, value: Uint8Array): this {
    this.#raw((BigInt(field) << 3n) | 2n);
    this.#raw(BigInt(value.length));
    this.#parts.push(Buffer.from(value));
    return this;
  }

  string(field: number, value: string): this {
    return this.bytes(field, Buffer.from(value, "utf8"));
  }

  message(field: number, build: (w: ProtoWriter) => void): this {
    const inner = new ProtoWriter();
    build(inner);
    return this.bytes(field, inner.finish());
  }

  finish(): Buffer {
    return Buffer.concat(this.#parts);
  }

  #raw(value: bigint): void {
    const out: number[] = [];
    let rest = value;
    while (rest > 0x7fn) {
      out.push(Number(rest & 0x7fn) | 0x80);
      rest >>= 7n;
    }
    out.push(Number(rest));
    this.#parts.push(Buffer.from(out));
  }
}

type WireValue = bigint | number | Buffer;

/** One decoded message. Unknown fields are kept but never looked at; a known field of the wrong wire type is an error. */
export class ProtoMessage {
  readonly #fields = new Map<number, WireValue[]>();

  constructor(buf: Buffer) {
    let pos = 0;
    const varint = (): bigint => {
      let value = 0n;
      for (let shift = 0n; shift < 70n; shift += 7n) {
        const byte = buf[pos];
        if (byte === undefined) throw new OpenDProtocolError("数据不完整");
        pos += 1;
        value |= BigInt(byte & 0x7f) << shift;
        if (byte < 0x80) return BigInt.asUintN(64, value);
      }
      throw new OpenDProtocolError("数字编码无效");
    };
    const slice = (length: number): Buffer => {
      if (length > buf.length - pos) throw new OpenDProtocolError("数据不完整");
      pos += length;
      return buf.subarray(pos - length, pos);
    };
    while (pos < buf.length) {
      const tag = varint();
      const field = Number(tag >> 3n);
      const wire = Number(tag & 7n);
      if (field < 1 || field > 0x1fffffff) throw new OpenDProtocolError("字段编号无效");
      let value: WireValue;
      if (wire === 0) value = varint();
      else if (wire === 1) value = slice(8).readDoubleLE(0);
      else if (wire === 2) value = slice(Number(varint()));
      else if (wire === 5) value = slice(4);
      else throw new OpenDProtocolError("字段类型无效");
      const seen = this.#fields.get(field);
      if (seen) seen.push(value);
      else this.#fields.set(field, [value]);
    }
  }

  uint64(field: number): bigint | undefined {
    const v = this.#fields.get(field)?.at(-1);
    if (v !== undefined && typeof v !== "bigint") throw new OpenDProtocolError(`字段 ${field} 类型不符`);
    return v;
  }

  int32(field: number): number | undefined {
    const v = this.uint64(field);
    return v === undefined ? undefined : Number(BigInt.asIntN(32, v));
  }

  /** Repeated int32, in either of the two encodings protobuf allows (one by one, or packed). */
  int32s(field: number): number[] {
    return (this.#fields.get(field) ?? []).flatMap((v) => {
      if (typeof v === "bigint") return [Number(BigInt.asIntN(32, v))];
      if (typeof v === "number") throw new OpenDProtocolError(`字段 ${field} 类型不符`);
      const out: number[] = [];
      let value = 0n;
      let shift = 0n;
      for (const byte of v) {
        value |= BigInt(byte & 0x7f) << shift;
        shift += 7n;
        if (byte < 0x80) {
          out.push(Number(BigInt.asIntN(32, value)));
          value = 0n;
          shift = 0n;
        } else if (shift >= 70n) throw new OpenDProtocolError("数字编码无效");
      }
      if (shift !== 0n) throw new OpenDProtocolError("数据不完整");
      return out;
    });
  }

  double(field: number): number | undefined {
    const v = this.#fields.get(field)?.at(-1);
    if (v !== undefined && typeof v !== "number") throw new OpenDProtocolError(`字段 ${field} 类型不符`);
    return v;
  }

  string(field: number): string | undefined {
    const v = this.#fields.get(field)?.at(-1);
    if (v !== undefined && !Buffer.isBuffer(v)) throw new OpenDProtocolError(`字段 ${field} 类型不符`);
    return v?.toString("utf8");
  }

  messages(field: number): ProtoMessage[] {
    return (this.#fields.get(field) ?? []).map((v) => {
      if (!Buffer.isBuffer(v)) throw new OpenDProtocolError(`字段 ${field} 类型不符`);
      return new ProtoMessage(v);
    });
  }

  message(field: number): ProtoMessage | undefined {
    return this.messages(field).at(-1);
  }
}

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new OpenDProtocolError(`缺少 ${name}`);
  return value;
}

/**
 * Exact decimal text of a double: the shortest digits that identify it, without exponent notation. Amounts go through
 * this into the decimal parser and are never calculated with as floating point.
 */
export function doubleToDecimalText(value: number): string {
  if (!Number.isFinite(value)) throw new OpenDProtocolError("金额或数量不是有效数字");
  const text = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!match) return text;
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = match;
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits.padEnd(point, "0")}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Requests: every request is `Request { c2s = 1 }`

function request(build: (c2s: ProtoWriter) => void): Buffer {
  return new ProtoWriter().message(1, build).finish();
}

/** Trd_Common.TrdHeader */
export type OpenDTrdHeader = { readonly trdEnv: number; readonly accId: bigint; readonly trdMarket: number };

function writeHeader(w: ProtoWriter, h: OpenDTrdHeader): void {
  w.varint(1, h.trdEnv).varint(2, h.accId).varint(3, h.trdMarket);
}

export function encodeInitConnect(input: { readonly clientId: string; readonly token?: string }): Buffer {
  // Official InitConnect.C2S only defines fields 1..6; unused token is intentionally not emitted on the wire.
  return request((w) => {
    w.varint(1, 100) // clientVer 1.0
      .string(2, input.clientId)
      .varint(3, false) // recvNotify: this connection takes no pushes
      .varint(4, -1) // packetEncAlgo: none
      .varint(5, FORMAT_PROTOBUF);
  });
}

export function encodeKeepAlive(unixSeconds: number): Buffer {
  return request((w) => w.varint(1, Math.floor(unixSeconds)));
}

/** Securities accounts, including the newer all-markets accounts (left out by OpenD unless asked for). */
export function encodeGetAccList(): Buffer {
  return request((w) => w.varint(1, 0).varint(2, 1).varint(3, true));
}

/** `currency` is mandatory for all-markets accounts and ignored for the others. */
export function encodeGetFunds(header: OpenDTrdHeader, currency: number): Buffer {
  return request((w) => w.message(1, (h) => writeHeader(h, header)).varint(3, currency));
}

export function encodeGetPositionList(header: OpenDTrdHeader): Buffer {
  return request((w) => w.message(1, (h) => writeHeader(h, header)));
}

/** Qot_Common.Security */
export type OpenDSecurity = { readonly market: number; readonly code: string };

export function encodeGetBasicQot(securities: readonly OpenDSecurity[]): Buffer {
  return request((w) => {
    for (const s of securities) w.message(1, (m) => m.varint(1, s.market).string(2, s.code));
  });
}

/** Qot_GetSecuritySnapshot.C2S: identical securityList = 1 layout; works without Qot_Sub (3001). */
export function encodeGetSecuritySnapshot(securities: readonly OpenDSecurity[]): Buffer {
  return encodeGetBasicQot(securities);
}

// ---------------------------------------------------------------------------------------------------------------------
// Responses: every response is `Response { retType = 1, retMsg = 2, errCode = 3, s2c = 4 }`

export type OpenDResponse =
  { readonly ok: true; readonly s2c: ProtoMessage } | { readonly ok: false; readonly retType: number; readonly retMsg: string };

const RET_UNKNOWN = -400;

export function decodeResponse(body: Buffer): OpenDResponse {
  const msg = new ProtoMessage(body);
  const retType = msg.int32(1) ?? RET_UNKNOWN;
  if (retType !== 0) return { ok: false, retType, retMsg: msg.string(2) ?? "" };
  return { ok: true, s2c: msg.message(4) ?? new ProtoMessage(Buffer.alloc(0)) };
}

/** InitConnect.S2C: only what is needed; the user number and the connection key are not even read out. */
export function decodeInitConnect(s2c: ProtoMessage): { readonly keepAliveSeconds: number } {
  required(s2c.int32(1), "serverVer");
  required(s2c.uint64(3), "connID");
  return { keepAliveSeconds: required(s2c.int32(5), "keepAliveInterval") };
}

/** Trd_Common.TrdAcc */
export type OpenDAccount = {
  readonly trdEnv: number;
  readonly accId: bigint;
  readonly markets: readonly number[];
  readonly accType: number;
  readonly cardNum: string | undefined;
  readonly securityFirm: number;
  readonly disabled: boolean;
};

export function decodeAccList(s2c: ProtoMessage): OpenDAccount[] {
  return s2c.messages(1).map((a) => ({
    trdEnv: required(a.int32(1), "trdEnv"),
    accId: required(a.uint64(2), "accID"),
    markets: a.int32s(3),
    accType: a.int32(4) ?? 0,
    cardNum: a.string(8) || a.string(5) || undefined,
    securityFirm: a.int32(6) ?? 0,
    disabled: a.int32(9) === 1,
  }));
}

/** Trd_Common.Funds: cash, and the account total (which also covers fund holdings OpenD does not list as positions). */
export type OpenDFunds = {
  readonly totalAssets: number;
  readonly cash: number;
  readonly currency: number | undefined;
  readonly byCurrency: readonly { readonly currency: number; readonly cash: number }[];
};

export function decodeFunds(s2c: ProtoMessage): OpenDFunds {
  const f = required(s2c.message(2), "funds");
  return {
    totalAssets: required(f.double(2), "totalAssets"),
    cash: required(f.double(3), "cash"),
    currency: f.int32(8) || undefined,
    byCurrency: f.messages(15).map((c) => ({
      currency: required(c.int32(1), "cashInfo.currency"),
      cash: required(c.double(2), "cashInfo.cash"),
    })),
  };
}

/** Trd_Common.Position */
export type OpenDPosition = {
  readonly short: boolean;
  readonly code: string;
  readonly name: string;
  readonly qty: number;
  readonly canSellQty: number;
  readonly price: number;
  readonly value: number;
  readonly costPrice: number | undefined;
  readonly secMarket: number | undefined;
  readonly currency: number | undefined;
  readonly trdMarket: number | undefined;
};

export function decodePositionList(s2c: ProtoMessage): OpenDPosition[] {
  return s2c.messages(2).map((p) => ({
    short: required(p.int32(2), "positionSide") === 1,
    code: required(p.string(3), "code"),
    name: required(p.string(4), "name"),
    qty: required(p.double(5), "qty"),
    canSellQty: required(p.double(6), "canSellQty"),
    price: required(p.double(7), "price"),
    value: required(p.double(9), "val"),
    // Average cost first; the older fields are only sent by older versions.
    costPrice: p.double(33) ?? p.double(32) ?? p.double(8),
    secMarket: p.int32(12) || undefined,
    currency: p.int32(30) || undefined,
    trdMarket: p.int32(31) || undefined,
  }));
}

/** Qot_Common.BasicQot */
export type OpenDQuote = OpenDSecurity & {
  readonly price: number;
  readonly updateTime: string;
  readonly updateTimestamp: number | undefined;
};

export function decodeBasicQot(s2c: ProtoMessage): OpenDQuote[] {
  return s2c.messages(1).map((q) => {
    const security = required(q.message(1), "security");
    return {
      market: required(security.int32(1), "security.market"),
      code: required(security.string(2), "security.code"),
      price: required(q.double(9), "curPrice"),
      updateTime: required(q.string(5), "updateTime"),
      updateTimestamp: q.double(18),
    };
  });
}

/**
 * Qot_GetSecuritySnapshot.S2C -> Snapshot.basic (SnapshotBasicData:
 * security=1, updateTime=7, highPrice=8, openPrice=9, lowPrice=10, lastClosePrice=11, curPrice=12, updateTimestamp=17).
 */
export function decodeSecuritySnapshot(s2c: ProtoMessage): OpenDQuote[] {
  return s2c.messages(1).map((snap) => {
    const basic = required(snap.message(1), "snapshot.basic");
    const security = required(basic.message(1), "security");
    return {
      market: required(security.int32(1), "security.market"),
      code: required(security.string(2), "security.code"),
      price: required(basic.double(12), "curPrice"),
      updateTime: required(basic.string(7), "updateTime"),
      updateTimestamp: basic.double(17),
    };
  });
}
