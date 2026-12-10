import type { Plugin } from "vite";

export function contentSecurityPolicy(isDev: boolean): string {
  const scriptSources = [
    "'self'",
    "'wasm-unsafe-eval'",
    ...(isDev ? ["'unsafe-inline'", "'unsafe-eval'"] : []),
  ];
  const devHttp = isDev ? " http://localhost:* http://127.0.0.1:*" : "";
  const devWs = isDev ? " ws://localhost:* ws://127.0.0.1:*" : "";
  return [
    "default-src 'self'",
    `script-src ${scriptSources.join(" ")}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    `img-src 'self' https:${devHttp} data: blob: liner-local: offy-local:`,
    `media-src 'self' https:${devHttp} data: blob: liner-local: offy-local:`,
    `connect-src 'self' https: wss:${devHttp}${devWs} data: blob: liner-local: offy-local:`,
    `frame-src 'self'${devHttp}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
  ].join("; ");
}

export function contentSecurityPolicyPlugin(): Plugin {
  let isDev = false;
  return {
    name: "offy-content-security-policy",
    configResolved(config) {
      isDev = config.command === "serve";
    },
    transformIndexHtml() {
      return [
        {
          tag: "meta",
          attrs: {
            "http-equiv": "Content-Security-Policy",
            content: contentSecurityPolicy(isDev),
          },
          injectTo: "head-prepend",
        },
      ];
    },
  };
}
