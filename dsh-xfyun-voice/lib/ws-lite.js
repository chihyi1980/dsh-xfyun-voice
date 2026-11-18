/**
 * Minimal RFC 6455 server-side WebSocket connection.
 *
 * DSH's host process already ships `ws`, but this plugin is loaded from a
 * directory outside the profile's node_modules tree, where a bare `ws`
 * specifier may not resolve. The client side therefore speaks the protocol
 * with this small implementation instead of depending on an install step.
 *
 * Scope: one text/binary message stream, ping/pong, close handshake, and
 * fragmented message assembly. No extensions (permessage-deflate is never
 * negotiated), no client-side mode.
 */
import { createHash } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** Encode one unmasked server frame. */
function encodeFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

class WsConnection {
  constructor(socket, handlers) {
    this.socket = socket;
    this.handlers = handlers;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.lastPong = Date.now();
    this.aliveTimer = undefined;
    socket.on("data", (chunk) => this.feed(chunk));
    socket.on("error", () => this.terminate());
    socket.on("close", () => this.finish());
    this.aliveTimer = setInterval(() => {
      if (Date.now() - this.lastPong > 90_000) {
        this.terminate();
        return;
      }
      this.write(OP_PING, Buffer.alloc(0));
    }, 30_000);
    this.aliveTimer.unref?.();
  }

  feed(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (!this.closed) {
      const frame = this.readFrame();
      if (frame === undefined) return;
      this.dispatch(frame);
    }
  }

  readFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return undefined;
    const first = buf[0];
    const second = buf[1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < 4) return undefined;
      length = buf.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buf.length < 10) return undefined;
      const wide = buf.readBigUInt64BE(2);
      if (wide > BigInt(MAX_MESSAGE_BYTES)) {
        this.closeWith(1009, "message too big");
        return undefined;
      }
      length = Number(wide);
      offset = 10;
    }
    if (length > MAX_MESSAGE_BYTES) {
      this.closeWith(1009, "message too big");
      return undefined;
    }
    const maskOffset = offset;
    if (masked) offset += 4;
    if (buf.length < offset + length) return undefined;
    let payload = buf.subarray(offset, offset + length);
    if (masked) {
      const mask = buf.subarray(maskOffset, maskOffset + 4);
      const copy = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i++) copy[i] = payload[i] ^ mask[i & 3];
      payload = copy;
    } else {
      payload = Buffer.from(payload);
    }
    this.buffer = buf.subarray(offset + length);
    return { fin, opcode, payload };
  }

  dispatch({ fin, opcode, payload }) {
    switch (opcode) {
      case OP_PING:
        this.write(OP_PONG, payload);
        return;
      case OP_PONG:
        this.lastPong = Date.now();
        return;
      case OP_CLOSE:
        this.closeWith(1000, "");
        return;
      case OP_TEXT:
      case OP_BINARY:
        if (!fin) {
          this.fragments = [payload];
          this.fragmentOpcode = opcode;
          return;
        }
        this.deliver(opcode, payload);
        return;
      case OP_CONT: {
        this.fragments.push(payload);
        const total = this.fragments.reduce((sum, part) => sum + part.length, 0);
        if (total > MAX_MESSAGE_BYTES) {
          this.closeWith(1009, "message too big");
          return;
        }
        if (fin) {
          const whole = Buffer.concat(this.fragments);
          const kind = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentOpcode = 0;
          this.deliver(kind, whole);
        }
        return;
      }
      default:
        this.closeWith(1002, "unsupported opcode");
    }
  }

  deliver(opcode, payload) {
    try {
      if (opcode === OP_TEXT) this.handlers.onText?.(payload.toString("utf8"));
      else this.handlers.onBinary?.(payload);
    } catch {
      this.closeWith(1011, "handler failed");
    }
  }

  write(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(opcode, payload));
    } catch {
      this.terminate();
    }
  }

  send(text) {
    this.write(OP_TEXT, Buffer.from(text, "utf8"));
  }

  /** Send one binary frame (raw PCM for text-to-speech playback). */
  sendBinary(payload) {
    this.write(OP_BINARY, payload);
  }

  closeWith(code, reason) {
    if (this.closed) return;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2, "utf8");
    this.write(OP_CLOSE, payload);
    this.closed = true;
    clearInterval(this.aliveTimer);
    const socket = this.socket;
    setTimeout(() => {
      if (!socket.destroyed) socket.end();
    }, 50).unref?.();
    this.finish();
  }

  terminate() {
    if (this.socket.destroyed) return;
    this.socket.destroy();
    this.finish();
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    this.closed = true;
    clearInterval(this.aliveTimer);
    this.handlers.onClose?.();
  }
}

/**
 * Complete the opening handshake on an already-upgraded socket.
 * @param req - the node IncomingMessage that triggered the upgrade.
 * @param socket - the raw net.Socket.
 * @param head - bytes already read past the request head.
 * @param handlers - onText, onBinary, onClose.
 * @returns the connection, or undefined when the request is not a valid WebSocket upgrade.
 */
export function acceptWebSocket(req, socket, head, handlers = {}) {
  const key = req.headers["sec-websocket-key"];
  const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
  if (upgrade !== "websocket" || typeof key !== "string" || key === "") {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return undefined;
  }
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  socket.setNoDelay?.(true);
  const connection = new WsConnection(socket, handlers);
  if (head !== undefined && head.length > 0) connection.feed(Buffer.from(head));
  return connection;
}
