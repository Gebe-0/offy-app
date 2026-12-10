import dns from "node:dns";
import net from "node:net";
import tls from "node:tls";
import https from "node:https";
import type { execFile as nodeExecFile } from "node:child_process";
import type { IpcMainInvokeEvent } from "electron";
import { handleTrusted } from "./ipc-guard.js";
import {
  MAIN_NET_HOST_RE,
  MAIN_NET_MAX_HOSTS,
  MAIN_NET_TRACE_MAX_HOPS,
  maskIp,
  parseTraceOutput,
  type MainNetResult,
} from "./netdiag.js";

const ALLOWED_DIAGNOSTIC_SUFFIXES = [
  "offy.app",
  "cloudfy.shop",
  "youtube.com",
  "googlevideo.com",
  "soundcloud.com",
  "spotify.com",
  "google.com",
  "cloudflare.com",
];

function isAllowedDiagnosticHost(host: string): boolean {
  const lower = host.toLowerCase();
  return ALLOWED_DIAGNOSTIC_SUFFIXES.some(
    (suffix) => lower === suffix || lower.endsWith(`.${suffix}`),
  );
}

export function registerNetDiagIpc(
  execFile: typeof nodeExecFile,
  isMainWindowFrame: (event: IpcMainInvokeEvent) => boolean,
): void {
  let inflight: Promise<MainNetResult> | null = null;
  let lastFinishedAt = 0;
  let lastResult: MainNetResult | null = null;
  const COOLDOWN_MS = 5_000;

  handleTrusted(
    "net:diagnose",
    async (_event, hosts: unknown): Promise<MainNetResult> => {
      if (inflight) return inflight;
      if (lastResult && Date.now() - lastFinishedAt < COOLDOWN_MS) {
        return lastResult;
      }

      const list = (
        Array.isArray(hosts)
          ? hosts.filter(
              (h): h is string =>
                typeof h === "string" &&
                MAIN_NET_HOST_RE.test(h) &&
                isAllowedDiagnosticHost(h),
            )
          : []
      ).slice(0, MAIN_NET_MAX_HOSTS);

      const run = (async (): Promise<MainNetResult> => {
        const timed = async <T>(
          fn: () => Promise<T>,
        ): Promise<{ ok: boolean; ms: number; value?: T; error?: string }> => {
          const start = Date.now();
          try {
            return { ok: true, ms: Date.now() - start, value: await fn() };
          } catch (err: any) {
            return {
              ok: false,
              ms: Date.now() - start,
              error: String(err?.code || err?.message || err).slice(0, 120),
            };
          }
        };

        const dnsChecks = await Promise.all(
          list.map(async (host) => {
            const r = await timed(() => dns.promises.lookup(host));
            return {
              host,
              ok: r.ok,
              ...(r.value ? { addresses: [r.value.address] } : {}),
              ms: r.ms,
              ...(!r.ok ? { error: r.error } : {}),
            };
          }),
        );

        const tcpChecks = await Promise.all(
          list.map(
            (host) =>
              new Promise<{
                host: string;
                port: number;
                ok: boolean;
                ms: number;
                error?: string;
              }>((resolve) => {
                const start = Date.now();
                const done = (ok: boolean, error?: string) =>
                  resolve({
                    host,
                    port: 443,
                    ok,
                    ms: Date.now() - start,
                    ...(error ? { error } : {}),
                  });
                const sock = new net.Socket();
                sock.setTimeout(5000);
                sock.once("connect", () => {
                  sock.destroy();
                  done(true);
                });
                sock.once("timeout", () => {
                  sock.destroy();
                  done(false, "timed out");
                });
                sock.once("error", (err) => {
                  sock.destroy();
                  done(
                    false,
                    String((err as any)?.code || err.message).slice(0, 120),
                  );
                });
                sock.connect(443, host);
              }),
          ),
        );

        // Keep TLS certificate validation enabled; capture verification errors cleanly.
        const tlsChecks = await Promise.all(
          list.map(
            (host) =>
              new Promise<{
                host: string;
                ok: boolean;
                protocol?: string;
                authorized?: boolean;
                subject?: string;
                issuer?: string;
                ms: number;
                error?: string;
              }>((resolve) => {
                const start = Date.now();
                const done = (patch: Record<string, unknown>) =>
                  resolve({ host, ms: Date.now() - start, ...patch } as any);
                let sock: tls.TLSSocket;
                try {
                  sock = tls.connect(
                    {
                      host,
                      port: 443,
                      servername: host,
                      rejectUnauthorized: true,
                      timeout: 5000,
                    },
                    () => {
                      const cert = sock.getPeerCertificate() as any;
                      const subject =
                        cert?.subject?.CN ||
                        JSON.stringify(cert?.subject || {}).slice(0, 120) ||
                        undefined;
                      const issuer =
                        cert?.issuer?.O ||
                        cert?.issuer?.CN ||
                        JSON.stringify(cert?.issuer || {}).slice(0, 120) ||
                        undefined;
                      const protocol = sock.getProtocol() || undefined;
                      const authorized = sock.authorized;
                      sock.destroy();
                      done({
                        ok: true,
                        protocol,
                        authorized,
                        ...(subject ? { subject } : {}),
                        ...(issuer ? { issuer } : {}),
                      });
                    },
                  );
                } catch (err: any) {
                  done({
                    ok: false,
                    error: String(err?.message || err).slice(0, 120),
                  });
                  return;
                }
                sock!.once("error", (err) => {
                  sock.destroy();
                  done({
                    ok: false,
                    authorized: false,
                    error: String((err as any)?.code || err.message).slice(
                      0,
                      120,
                    ),
                  });
                });
                sock!.once("timeout", () => {
                  sock.destroy();
                  done({ ok: false, error: "timed out" });
                });
              }),
          ),
        );

        const fetchControl = (
          name: string,
          url: string,
          pick?: (body: string) => string | undefined,
        ): Promise<{
          name: string;
          ok: boolean;
          status?: number;
          detail?: string;
          ms: number;
          error?: string;
        }> =>
          new Promise((resolve) => {
            const start = Date.now();
            const done = (patch: Record<string, unknown>) =>
              resolve({ name, ms: Date.now() - start, ...patch } as any);
            let req: ReturnType<typeof https.get>;
            try {
              req = https.get(
                url,
                {
                  timeout: 6000,
                  headers: { "user-agent": "offy-connectivity/1.0" },
                },
                (res) => {
                  let body = "";
                  res.on("data", (chunk) => {
                    if (body.length < 2048)
                      body += chunk.toString().slice(0, 2048 - body.length);
                  });
                  res.on("end", () => {
                    const detail = pick?.(body);
                    done({
                      ok: (res.statusCode ?? 0) < 400,
                      status: res.statusCode,
                      ...(detail ? { detail } : {}),
                    });
                  });
                },
              );
            } catch (err: any) {
              done({
                ok: false,
                error: String(err?.message || err).slice(0, 120),
              });
              return;
            }
            req!.once("timeout", () => {
              req.destroy(new Error("timed out"));
            });
            req!.once("error", (err) => {
              done({
                ok: false,
                error: String((err as any)?.code || err.message).slice(0, 120),
              });
            });
          });

        const controls = await Promise.all([
          fetchControl("google", "https://www.google.com/generate_204"),
          fetchControl(
            "cloudflare",
            "https://cloudflare.com/cdn-cgi/trace",
            (body) => {
              const ip = /^ip=(.+)$/m.exec(body)?.[1]?.trim();
              const loc = /^loc=(.+)$/m.exec(body)?.[1]?.trim();
              return ip
                ? `ip ${maskIp(ip)}${loc ? ` · ${loc}` : ""}`
                : loc
                  ? loc
                  : undefined;
            },
          ),
        ]);

        const traceHost = list[0];
        let trace: MainNetResult["trace"] = null;
        if (traceHost) {
          const start = Date.now();
          const isWin = process.platform === "win32";
          const cmd = isWin ? "tracert" : "traceroute";
          const args = isWin
            ? [
                "-d",
                "-w",
                "1000",
                "-h",
                String(MAIN_NET_TRACE_MAX_HOPS),
                traceHost,
              ]
            : [
                "-n",
                "-w",
                "1",
                "-q",
                "1",
                "-m",
                String(MAIN_NET_TRACE_MAX_HOPS),
                traceHost,
              ];
          trace = await new Promise((resolve) => {
            execFile(
              cmd,
              args,
              { timeout: 30000, maxBuffer: 16 * 1024 },
              (err, stdout) => {
                const hops = parseTraceOutput(String(stdout || ""));
                if (err && (err as any)?.code === "ENOENT") {
                  resolve({
                    host: traceHost,
                    ok: false,
                    hops: [],
                    ms: Date.now() - start,
                    error: "traceroute not installed",
                  });
                } else {
                  resolve({
                    host: traceHost,
                    ok: hops.length > 0,
                    hops,
                    ms: Date.now() - start,
                    ...(!err
                      ? {}
                      : {
                          error: String(
                            (err as any)?.code || err.message,
                          ).slice(0, 120),
                        }),
                  });
                }
              },
            );
          });
        }

        let resolvers: string[] | undefined;
        try {
          resolvers = dns.getServers();
        } catch {
          resolvers = undefined;
        }

        const result: MainNetResult = {
          dns: dnsChecks.map((d) => ({
            ...d,
            ...(resolvers ? { resolvers } : {}),
          })),
          tcp: tcpChecks,
          tls: tlsChecks,
          controls,
          trace,
          platform: `${process.platform} ${process.arch}`,
        };
        lastResult = result;
        lastFinishedAt = Date.now();
        return result;
      })();

      inflight = run;
      try {
        return await run;
      } finally {
        if (inflight === run) inflight = null;
      }
    },
    isMainWindowFrame,
  );
}
