import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import icons from "unplugin-icons/vite";
import electron from "vite-plugin-electron/simple";
import path from "path";
import pkg from "./package.json" with { type: "json" };
import { contentSecurityPolicyPlugin } from "./vite.csp.ts";

export default defineConfig(({ command, mode }) => {
  const rootDir = import.meta.dirname;
  const channel =
    process.env.LINER_CHANNEL ??
    loadEnv(mode, rootDir, ["LINER_CHANNEL"]).LINER_CHANNEL ??
    "production";
  if (command === "serve") {
    const devEnv = loadEnv(mode, rootDir, ["OFFY_", "VITE_API_URL"]);
    for (const name of [
      "OFFY_DEV_SIGNING_SECRET",
      "OFFY_SIMULATE",
      "OFFY_SIMULATE_COUNTRY",
      "VITE_API_URL",
    ]) {
      if (devEnv[name] && !process.env[name]) process.env[name] = devEnv[name];
    }
  }

  return {
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __LINER_CHANNEL__: JSON.stringify(channel),
    },
    plugins: [
      react(),
      tailwindcss(),
      icons({ compiler: "jsx", jsx: "react" }),
      contentSecurityPolicyPlugin(),
      electron({
        main: {
          entry: "electron/main.ts",
          vite: {
            define: {
              __APP_VERSION__: JSON.stringify(pkg.version),
              __LINER_CHANNEL__: JSON.stringify(channel),
            },
          },
        },
        preload: [
          {
            input: "electron/preload.ts",
            vite: {
              build: {
                rollupOptions: {
                  output: {
                    format: "cjs",
                    entryFileNames: "[name].cjs",
                  },
                },
              },
            },
          },
          {
            input: {
              "potoken-preload": "electron/youtube/potoken-preload-entry.ts",
            },
            vite: {
              build: {
                rollupOptions: {
                  output: {
                    format: "cjs",
                    entryFileNames: "[name].cjs",
                  },
                },
              },
            },
          },
        ],
      }),
    ],
    clearScreen: false,
    resolve: {
      alias: {
        "@": path.resolve(rootDir, "./src"),
      },
    },
    server: {
      port: 5173,
      strictPort: true,
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      chunkSizeWarningLimit: 900,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes("node_modules")) return;
            if (id.includes("youtubei.js") || id.includes("googlevideo")) {
              return "vendor-youtube";
            }
            if (
              id.includes("framer-motion") ||
              id.includes("gsap") ||
              id.includes("lottie-web")
            ) {
              return "vendor-motion";
            }
            if (
              id.includes("@mingcute/react") ||
              id.includes("@solar-icons/react") ||
              id.includes("react-icons")
            ) {
              return "vendor-icons";
            }
            if (
              id.includes("react-dom") ||
              id.includes("react-router") ||
              id.includes("zustand")
            ) {
              return "vendor-react";
            }
          },
        },
      },
    },
  };
});
