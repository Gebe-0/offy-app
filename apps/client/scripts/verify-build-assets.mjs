import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const rootDir = path.resolve(import.meta.dirname, "..");
const { build } = JSON.parse(
  readFileSync(path.join(rootDir, "package.json"), "utf8"),
);
const required = [build.linux?.icon, build.win?.icon, build.mac?.icon].filter(
  (p) => typeof p === "string",
);

const missing = [];
for (const rel of required) {
  const abs = path.join(rootDir, rel);
  if (!existsSync(abs)) {
    missing.push(rel);
    continue;
  }
  const st = statSync(abs);
  if (st.isDirectory()) {
    const pngs = readdirSync(abs).filter(
      (f) =>
        f.toLowerCase().endsWith(".png") &&
        statSync(path.join(abs, f)).size > 0,
    );
    if (pngs.length === 0) {
      missing.push(`${rel} (no non-empty .png icons)`);
    }
  } else if (st.size === 0) {
    missing.push(`${rel} (empty file)`);
  }
}

if (missing.length > 0) {
  console.error(
    `Missing or invalid icons referenced by the build config: ${missing.join(", ")}`,
  );
  process.exit(1);
}
console.log(`Build icons present: ${required.join(", ")}`);
