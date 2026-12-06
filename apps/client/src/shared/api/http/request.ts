import { getAuthSession } from "../auth-session";
import { executeRequest, type RequestInput } from "./executeRequest";

const inFlightGets = new Map<string, Promise<unknown>>();

if (typeof window !== "undefined") {
  window.addEventListener("auth:changed", () => {
    inFlightGets.clear();
  });
}

function sharable(input: RequestInput): boolean {
  return (
    input.method === "GET" &&
    !input.signal &&
    !input.onResponse &&
    !input.headers
  );
}

export function request(input: RequestInput): Promise<unknown> {
  if (!sharable(input)) return executeRequest(input);
  const owner = getAuthSession()?.user?.id ?? "anon";
  const key = `${owner}::${input.path}::${input.allowRefresh !== false}`;
  const inFlight = inFlightGets.get(key);
  if (inFlight) return inFlight;
  const promise = executeRequest(input).finally(() => {
    inFlightGets.delete(key);
  });
  inFlightGets.set(key, promise);
  return promise;
}
