import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const viteEntry = join(process.cwd(), "node_modules", "vite", "bin", "vite.js");

if (!existsSync(viteEntry)) {
  console.error("[dev] Missing Vite dependency. Run npm install first.");
  process.exit(1);
}

const children = [];

if (await isHealthy("http://127.0.0.1:8787/health")) {
  console.log("[dev] Reusing existing JD proxy on http://127.0.0.1:8787");
} else {
  children.push(start("jd-proxy", ["scripts/jd-proxy.mjs"]));
}

children.push(start("vite", [viteEntry, "--host", "127.0.0.1"]));

let shuttingDown = false;

for (const child of children) {
  child.on("exit", (code) => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const other of children) {
      if (other !== child && !other.killed) other.kill();
    }
    process.exit(code ?? 0);
  });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    shuttingDown = true;
    for (const child of children) {
      if (!child.killed) child.kill();
    }
    process.exit(0);
  });
}

function start(name, args) {
  try {
    const child = spawn(process.execPath, args, {
      stdio: "inherit",
      shell: false,
      cwd: process.cwd()
    });
    child.on("error", (error) => {
      console.error(`[dev] Failed to start ${name}:`, error);
      process.exit(1);
    });
    return child;
  } catch (error) {
    console.error(`[dev] Failed to start ${name}:`, error);
    process.exit(1);
  }
}

async function isHealthy(url) {
  try {
    const response = await fetch(url);
    return response.ok;
  } catch {
    return false;
  }
}
