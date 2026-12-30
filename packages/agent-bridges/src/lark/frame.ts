/**
 * The frames of the platform's long connection (`pbbp2.Frame`, protobuf), by
 * hand: nine fields are not worth a dependency.
 *
 * ```proto
 * message Header { string key = 1; string value = 2; }
 * message Frame {
 *   uint64 SeqID = 1; uint64 LogID = 2; int32 service = 3; int32 method = 4;
 *   repeated Header headers = 5; string payloadEncoding = 6;
 *   string payloadType = 7; bytes payload = 8; string LogIDNew = 9;
 * }
 * ```
 */

export interface Frame {
  seqId: bigint;
  logId: bigint;
  service: number;
  /** 0: control (ping, pong); 1: data (an event). */
  method: number;
  headers: [string, string][];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
}

export const CONTROL = 0;
export const DATA = 1;

export const header = (f: Frame, key: string) =>
  f.headers.find(([k]) => k === key)?.[1];

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

class Writer {
  private bytes: number[] = [];
  varint(n: bigint) {
    let v = BigInt.asUintN(64, n);
    while (v > 0x7fn) {
      this.bytes.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    this.bytes.push(Number(v));
  }
  tag(field: number, wire: number) {
    this.varint(BigInt((field << 3) | wire));
  }
  int(field: number, n: bigint | number) {
    this.tag(field, 0);
    // A negative int32 goes as ten bytes, as protobuf has it.
    this.varint(BigInt(n));
  }
  chunk(field: number, b: Uint8Array) {
    this.tag(field, 2);
    this.varint(BigInt(b.length));
    for (const x of b) this.bytes.push(x);
  }
  done() {
    return Uint8Array.from(this.bytes);
  }
}

export function encodeFrame(f: Frame): Uint8Array {
  const w = new Writer();
  w.int(1, f.seqId);
  w.int(2, f.logId);
  w.int(3, f.service);
  w.int(4, f.method);
  for (const [key, value] of f.headers) {
    const h = new Writer();
    h.chunk(1, utf8.encode(key));
    h.chunk(2, utf8.encode(value));
    w.chunk(5, h.done());
  }
  if (f.payloadEncoding !== undefined)
    w.chunk(6, utf8.encode(f.payloadEncoding));
  if (f.payloadType !== undefined) w.chunk(7, utf8.encode(f.payloadType));
  if (f.payload !== undefined) w.chunk(8, f.payload);
  if (f.logIdNew !== undefined) w.chunk(9, utf8.encode(f.logIdNew));
  return w.done();
}

class Reader {
  at = 0;
  constructor(private readonly b: Uint8Array) {}
  get more() {
    return this.at < this.b.length;
  }
  varint(): bigint {
    let v = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (this.at >= this.b.length) throw new Error("a frame ends too soon");
      const x = this.b[this.at++] as number;
      v |= BigInt(x & 0x7f) << shift;
      if (x < 0x80) return BigInt.asUintN(64, v);
    }
    throw new Error("a number in a frame is too long");
  }
  chunk(): Uint8Array {
    const n = Number(this.varint());
    if (this.at + n > this.b.length) throw new Error("a frame ends too soon");
    const out = this.b.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
  skip(wire: number) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.at += 8;
    else if (wire === 2) this.chunk();
    else if (wire === 5) this.at += 4;
    else throw new Error(`a frame has a field of wire type ${wire}`);
  }
}

const int32 = (v: bigint) => Number(BigInt.asIntN(32, v));

export function decodeFrame(bytes: Uint8Array): Frame {
  const r = new Reader(bytes);
  const f: Frame = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [] };
  while (r.more) {
    const tag = Number(r.varint());
    const field = tag >> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 0) f.seqId = r.varint();
    else if (field === 2 && wire === 0) f.logId = r.varint();
    else if (field === 3 && wire === 0) f.service = int32(r.varint());
    else if (field === 4 && wire === 0) f.method = int32(r.varint());
    else if (field === 5 && wire === 2) {
      const h = new Reader(r.chunk());
      let key = "";
      let value = "";
      while (h.more) {
        const t = Number(h.varint());
        if (t >> 3 === 1 && (t & 7) === 2) key = fromUtf8.decode(h.chunk());
        else if (t >> 3 === 2 && (t & 7) === 2)
          value = fromUtf8.decode(h.chunk());
        else h.skip(t & 7);
      }
      f.headers.push([key, value]);
    } else if (field === 6 && wire === 2)
      f.payloadEncoding = fromUtf8.decode(r.chunk());
    else if (field === 7 && wire === 2)
      f.payloadType = fromUtf8.decode(r.chunk());
    else if (field === 8 && wire === 2) f.payload = r.chunk().slice();
    else if (field === 9 && wire === 2) f.logIdNew = fromUtf8.decode(r.chunk());
    else r.skip(wire);
  }
  return f;
}
