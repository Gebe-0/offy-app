import crypto from "node:crypto";
import { SIGNER_WASM_BASE64 } from "./signer";

export interface SignRequestInput {
  method: string;
  path: string;
  body?: string | null;
  timestamp?: number;
}

export interface SignedRequestHeaders {
  signature: string;
  timestamp: number;
  nonce: string;
}

// maintains clock delta between client and server (ms), clamped to +/- 24h
const MAX_CLOCK_OFFSET_MS = 24 * 60 * 60 * 1000;
const MAX_WASM_STR_BYTES = 16 * 1024 * 1024;
const MAX_COVER_PAYLOAD_BYTES = 8 * 1024;
const MAX_RAW_SIGN_BYTES = 64 * 1024;

let serverTimeOffsetMs = 0;

function clampClockOffset(offsetMs: number): number {
  return Math.max(
    -MAX_CLOCK_OFFSET_MS,
    Math.min(MAX_CLOCK_OFFSET_MS, offsetMs),
  );
}

export function setServerTimeOffset(offsetMs: number): void {
  if (Number.isFinite(offsetMs)) {
    serverTimeOffsetMs = clampClockOffset(offsetMs);
  }
}

// parses date header from server response and calculates clock delta
export function syncServerTime(dateHeaderOrMs: string | number | Date): number {
  const serverMs =
    typeof dateHeaderOrMs === "number"
      ? dateHeaderOrMs
      : typeof dateHeaderOrMs === "string"
        ? Date.parse(dateHeaderOrMs)
        : dateHeaderOrMs.getTime();

  if (!Number.isNaN(serverMs) && serverMs > 0) {
    serverTimeOffsetMs = clampClockOffset(serverMs - Date.now());
  }
  return serverTimeOffsetMs;
}

export function getServerTimeOffset(): number {
  return serverTimeOffsetMs;
}

export function getAdjustedTimestamp(): number {
  return Math.floor((Date.now() + serverTimeOffsetMs) / 1000);
}

interface WasmSignerExports {
  liner_alloc: (len: number) => number;
  liner_dealloc: (ptr: number, len: number) => void;
  liner_get_result_ptr: () => number;
  liner_get_result_len: () => number;
  liner_sign_cover_url: (ptr: number, len: number) => number;
  liner_sign_request: (
    method_ptr: number,
    method_len: number,
    path_ptr: number,
    path_len: number,
    body_ptr: number,
    body_len: number,
    timestamp: bigint,
    nonce_ptr: number,
    nonce_len: number,
  ) => number;
  liner_sign_monitor_request: (
    method_ptr: number,
    method_len: number,
    path_ptr: number,
    path_len: number,
    body_ptr: number,
    body_len: number,
    timestamp: bigint,
    nonce_ptr: number,
    nonce_len: number,
  ) => number;
  liner_sign_raw_payload: (ptr: number, len: number) => number;
  memory: WebAssembly.Memory;
}

let wasmExportsInstance: WasmSignerExports | null = null;
let devSigningSecret: string | undefined;

export function setDevSigningSecret(secret: string | undefined): void {
  devSigningSecret = secret?.trim() || undefined;
}

export function signWithSecret(
  secret: string,
  method: string,
  path: string,
  body: string,
  timestamp: number,
  nonce: string,
): string {
  const bodySha256 = crypto.createHash("sha256").update(body).digest("hex");
  const canonical = `${method.toUpperCase().trim()}\n${path.split("?")[0].trim()}\n${timestamp}\n${nonce}\n${bodySha256}`;
  return crypto
    .createHmac("sha256", secret)
    .update(canonical)
    .digest("base64url");
}

function getWasmExports(): WasmSignerExports {
  if (wasmExportsInstance) return wasmExportsInstance;

  const wasmBuffer = Buffer.from(SIGNER_WASM_BASE64, "base64");
  const wasmModule = new WebAssembly.Module(wasmBuffer);
  const wasmInstance = new WebAssembly.Instance(wasmModule, {});
  wasmExportsInstance = wasmInstance.exports as unknown as WasmSignerExports;
  return wasmExportsInstance;
}

function passStringToWasm(
  exports: WasmSignerExports,
  str: string,
  maxBytes = MAX_WASM_STR_BYTES,
): { ptr: number; len: number; free: () => void } {
  const bytes = Buffer.from(str, "utf8");
  if (bytes.length > maxBytes) {
    throw new Error(
      `wasm signing payload exceeds limit (${bytes.length} > ${maxBytes})`,
    );
  }
  const ptr = exports.liner_alloc(bytes.length);
  if (bytes.length > 0 && ptr === 0) {
    throw new Error("wasm liner_alloc returned null pointer");
  }
  if (bytes.length > 0) {
    const memoryView = new Uint8Array(exports.memory.buffer, ptr, bytes.length);
    memoryView.set(bytes);
  }
  return {
    ptr,
    len: bytes.length,
    free: () => {
      if (ptr !== 0) exports.liner_dealloc(ptr, bytes.length);
    },
  };
}

function readResultFromWasm(exports: WasmSignerExports): string {
  const ptr = exports.liner_get_result_ptr();
  const len = exports.liner_get_result_len();
  if (!ptr || len === 0) return "";
  const memoryView = new Uint8Array(exports.memory.buffer, ptr, len);
  return Buffer.from(memoryView).toString("utf8");
}

// signs cover url token via in-memory wasm
export function signCoverUrl(payload: string): string {
  const wasm = getWasmExports();
  const payloadBuf = passStringToWasm(wasm, payload, MAX_COVER_PAYLOAD_BYTES);
  try {
    const code = wasm.liner_sign_cover_url(payloadBuf.ptr, payloadBuf.len);
    if (code !== 0) {
      throw new Error(`wasm sign_cover_url failed with code ${code}`);
    }
    return readResultFromWasm(wasm);
  } finally {
    payloadBuf.free();
  }
}

// signs api request with canonical string and hmac-sha256 using server-adjusted timestamp
export function signRequest(input: SignRequestInput): SignedRequestHeaders {
  const timestamp = input.timestamp ?? getAdjustedTimestamp();
  const nonce = crypto.randomBytes(8).toString("hex");

  if (devSigningSecret) {
    return {
      signature: signWithSecret(
        devSigningSecret,
        input.method,
        input.path,
        input.body ?? "",
        timestamp,
        nonce,
      ),
      timestamp,
      nonce,
    };
  }

  const wasm = getWasmExports();

  const methodBuf = passStringToWasm(wasm, input.method);
  const pathBuf = passStringToWasm(wasm, input.path);
  const bodyBuf = passStringToWasm(wasm, input.body ?? "");
  const nonceBuf = passStringToWasm(wasm, nonce);

  try {
    const code = wasm.liner_sign_request(
      methodBuf.ptr,
      methodBuf.len,
      pathBuf.ptr,
      pathBuf.len,
      bodyBuf.ptr,
      bodyBuf.len,
      BigInt(timestamp),
      nonceBuf.ptr,
      nonceBuf.len,
    );

    if (code !== 0) {
      throw new Error(`wasm sign_request failed with code ${code}`);
    }

    const signature = readResultFromWasm(wasm);
    return {
      signature,
      timestamp,
      nonce,
    };
  } finally {
    methodBuf.free();
    pathBuf.free();
    bodyBuf.free();
    nonceBuf.free();
  }
}

// signs monitor telemetry request using server-adjusted timestamp
export function signMonitorRequest(
  input: SignRequestInput,
): SignedRequestHeaders {
  const wasm = getWasmExports();
  const timestamp = input.timestamp ?? getAdjustedTimestamp();
  const nonce = crypto.randomBytes(8).toString("hex");

  const methodBuf = passStringToWasm(wasm, input.method);
  const pathBuf = passStringToWasm(wasm, input.path);
  const bodyBuf = passStringToWasm(wasm, input.body ?? "");
  const nonceBuf = passStringToWasm(wasm, nonce);

  try {
    const code = wasm.liner_sign_monitor_request(
      methodBuf.ptr,
      methodBuf.len,
      pathBuf.ptr,
      pathBuf.len,
      bodyBuf.ptr,
      bodyBuf.len,
      BigInt(timestamp),
      nonceBuf.ptr,
      nonceBuf.len,
    );

    if (code !== 0) {
      throw new Error(`wasm sign_monitor_request failed with code ${code}`);
    }

    const signature = readResultFromWasm(wasm);
    return {
      signature,
      timestamp,
      nonce,
    };
  } finally {
    methodBuf.free();
    pathBuf.free();
    bodyBuf.free();
    nonceBuf.free();
  }
}

// signs raw byte buffer with strict byte ceiling and allocator bounds check
export function signRawPayload(payload: Buffer | Uint8Array): string {
  const wasm = getWasmExports();
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (bytes.length > MAX_RAW_SIGN_BYTES) {
    throw new Error(
      `wasm raw signing payload exceeds limit (${bytes.length} > ${MAX_RAW_SIGN_BYTES})`,
    );
  }
  const ptr = wasm.liner_alloc(bytes.length);
  if (bytes.length > 0 && ptr === 0) {
    throw new Error("wasm liner_alloc returned null pointer");
  }
  if (bytes.length > 0) {
    const memoryView = new Uint8Array(wasm.memory.buffer, ptr, bytes.length);
    memoryView.set(bytes);
  }
  try {
    const code = wasm.liner_sign_raw_payload(ptr, bytes.length);
    if (code !== 0) {
      throw new Error(`wasm sign_raw_payload failed with code ${code}`);
    }
    return readResultFromWasm(wasm);
  } finally {
    if (ptr !== 0) wasm.liner_dealloc(ptr, bytes.length);
  }
}
