import { telemetry } from "@/shared/telemetry";
import { ApiError } from "../apiError";

export interface RequestTrace {
  method: string;
  path: string;
  startTime: number;
}

export interface ConnectivityFailureEntry {
  method: string;
  path: string;
  status?: number;
  code?: string;
  latencyMs: number;
}

type ConnectivityFailureReporter = (entry: ConnectivityFailureEntry) => void;

let reportConnectivityFailure: ConnectivityFailureReporter | null = null;

export function registerConnectivityFailureReporter(
  reporter: ConnectivityFailureReporter | null,
): void {
  reportConnectivityFailure = reporter;
}

export function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

export function isConnectivityFailure(err: unknown): boolean {
  const status = statusOf(err);
  return status === 0 || (status !== undefined && status >= 500);
}

export function stripQuery(path: string): string {
  const cut = path.indexOf("?");
  return cut === -1 ? path : path.slice(0, cut);
}

export function isPlaybackPath(path: string): boolean {
  return /^\/v1\/tracks\/[^/]+\/(?:playback|lyrics)(?:\/|$)/.test(
    stripQuery(path),
  );
}

export function elapsedMs(trace: RequestTrace): number {
  return Math.round(performance.now() - trace.startTime);
}

export function recordFailure(
  trace: RequestTrace,
  status: number,
  code?: string,
): void {
  reportConnectivityFailure?.({
    method: trace.method,
    path: stripQuery(trace.path),
    status,
    ...(code ? { code } : {}),
    latencyMs: elapsedMs(trace),
  });
}

export function recordFetchFailure(trace: RequestTrace, err: unknown): void {
  telemetry.trackNetwork(trace.method, trace.path, 0, elapsedMs(trace));
  if (isConnectivityFailure(err) && !isPlaybackPath(trace.path)) {
    recordFailure(trace, statusOf(err) ?? 0);
  }
}

export function requestIdOf(res: Response): string | undefined {
  return res.headers?.get?.("x-request-id") ?? undefined;
}

export async function errorFromResponse(
  trace: RequestTrace,
  res: Response,
): Promise<ApiError> {
  const requestId = requestIdOf(res);
  const body: unknown = await res.json().catch(() => ({}));
  const fields = new Map<string, unknown>(
    body && typeof body === "object" ? Object.entries(body) : [],
  );
  const message = fields.get("message");
  const code = fields.get("code");
  const error = new ApiError(
    res.status,
    typeof message === "string" ? message : res.statusText,
    typeof code === "string" ? code : undefined,
    requestId,
    fields.get("details"),
  );
  if (isConnectivityFailure(error) && !isPlaybackPath(trace.path)) {
    recordFailure(trace, res.status, error.code);
  }
  return error;
}
