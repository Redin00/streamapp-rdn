/**
 * Production orchestrator: ensures the Vite/Nitro production build exists,
 * starts the hardened Python streaming API service, waits for it to be healthy,
 * then starts the compiled Nitro Node.js production server (.output/server/index.mjs).
 *
 * Usage:
 *   npm start            (builds automatically if .output/ is missing or not node-server)
 *   npm run start:build  (forces a fresh production build before starting)
 *   node scripts/start.cjs [--build] [--install]
 */

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const PY_DIR = path.join(ROOT, "python-service");
const VENV_DIR = path.join(PY_DIR, ".venv");
const SERVER_ENTRY = path.join(ROOT, ".output", "server", "index.mjs");
const NITRO_META = path.join(ROOT, ".output", "nitro.json");

function loadRootEnv() {
  const envPath = path.join(ROOT, ".env");
  if (!fs.existsSync(envPath)) return;

  for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    const value = rawValue.trim().replace(/^("|')(.*)\1$/, "$2");
    process.env[key] = value;
  }
}

loadRootEnv();

process.env["NODE_ENV"] = "production";

const SC_PORT = parseInt(process.env["SC_PORT"] || "8000", 10);
const SC_HOST = process.env["SC_HOST"] || "0.0.0.0";
const WEB_PORT = parseInt(process.env["PORT"] || process.env["NITRO_PORT"] || "3000", 10);
const WEB_HOST = process.env["HOST"] || process.env["NITRO_HOST"] || "0.0.0.0";
const STREAMING_API_URL = process.env["STREAMING_API_URL"] || `http://127.0.0.1:${SC_PORT}`;

const FORCE_BUILD = process.argv.includes("--build");
const FORCE_INSTALL = process.argv.includes("--install");

const COLOR_PY = "\x1b[36m";
const COLOR_WEB = "\x1b[32m";
const COLOR_ERR = "\x1b[31m";
const COLOR_INFO = "\x1b[34m";
const COLOR_RESET = "\x1b[0m";

function log(source, color, msg) {
  const prefix = source ? `${color}[${source}]${COLOR_RESET} ` : "";
  console.log(`${prefix}${msg}`);
}

function findSystemPython() {
  const candidates =
    process.platform === "win32" ? ["python.exe", "python", "py"] : ["python3", "python"];
  for (const cmd of candidates) {
    const result = spawnSync(cmd, ["--version"], { shell: true, stdio: "pipe" });
    if (result.status === 0) return cmd;
  }
  throw new Error("Python 3.10+ is required but was not found on PATH.");
}

function getVenvPython() {
  return process.platform === "win32"
    ? path.join(VENV_DIR, "Scripts", "python.exe")
    : path.join(VENV_DIR, "bin", "python");
}

function ensureVenv() {
  const python = findSystemPython();
  const venvPy = getVenvPython();
  if (fs.existsSync(venvPy)) {
    log("python", COLOR_PY, "using existing .venv");
    return venvPy;
  }
  log("python", COLOR_PY, "creating .venv...");
  const create = spawnSync(python, ["-m", "venv", ".venv"], {
    cwd: PY_DIR,
    stdio: "inherit",
  });
  if (create.status !== 0) {
    throw new Error("Failed to create Python virtual environment.");
  }
  return venvPy;
}

function ensureDeps(python) {
  if (!FORCE_INSTALL) {
    const check = spawnSync(
      python,
      ["-c", "import fastapi, uvicorn, PIL, dotenv, requests, curl_cffi"],
      { cwd: PY_DIR, stdio: "pipe" },
    );
    if (check.status === 0) {
      log("python", COLOR_PY, "dependencies already installed");
      return;
    }
  }
  log("python", COLOR_PY, "installing requirements...");
  const install = spawnSync(python, ["-m", "pip", "install", "-r", "requirements.txt"], {
    cwd: PY_DIR,
    stdio: "inherit",
  });
  if (install.status !== 0) {
    throw new Error("Failed to install Python dependencies.");
  }
}

function needsProductionBuild() {
  if (FORCE_BUILD) return true;
  if (!fs.existsSync(SERVER_ENTRY) || !fs.existsSync(NITRO_META)) return true;
  try {
    const meta = JSON.parse(fs.readFileSync(NITRO_META, "utf8"));
    return meta.preset !== "node-server";
  } catch {
    return true;
  }
}

function runProductionBuild() {
  log("build", COLOR_INFO, "building production bundle (vite build, node-server preset)...");
  const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
  const result = spawnSync(npxCmd, ["vite", "build"], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "production" },
    stdio: "inherit",
  });
  if (result.status !== 0 || !fs.existsSync(SERVER_ENTRY)) {
    throw new Error("Production build failed (.output/server/index.mjs was not generated).");
  }
  log("build", COLOR_INFO, "production build complete");
}

function isPortListening(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host: "127.0.0.1" }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function waitForHealth(url, timeoutMs = 30000, intervalMs = 400) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      http
        .get(url, (res) => {
          if (res.statusCode === 200) {
            res.resume();
            resolve();
          } else {
            res.resume();
            retry();
          }
        })
        .on("error", retry);

      function retry() {
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Service did not become healthy at ${url}`));
          return;
        }
        setTimeout(check, intervalMs);
      }
    };
    check();
  });
}

function createService(python) {
  log("python", COLOR_PY, `starting production uvicorn on ${SC_HOST}:${SC_PORT}...`);
  const args = [
    "-m",
    "uvicorn",
    "main:app",
    "--host",
    SC_HOST,
    "--port",
    String(SC_PORT),
    "--no-server-header",
    "--limit-concurrency",
    "200",
    "--timeout-keep-alive",
    "15",
  ];
  if (process.env["SC_TRUST_PROXY"] === "1") {
    args.push("--proxy-headers");
  }
  return spawn(python, args, {
    cwd: PY_DIR,
    env: { ...process.env, NODE_ENV: "production" },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function createWebServer() {
  log("web", COLOR_WEB, `starting production Nitro server on ${WEB_HOST}:${WEB_PORT}...`);
  return spawn(process.execPath, [SERVER_ENTRY], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(WEB_PORT),
      NITRO_PORT: String(WEB_PORT),
      HOST: WEB_HOST,
      NITRO_HOST: WEB_HOST,
      STREAMING_API_URL,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function pipeLines(stream, label, color) {
  let buffer = "";
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (line) log(label, color, line);
    }
  });
  stream.on("end", () => {
    if (buffer) log(label, color, buffer);
  });
}

function killProcess(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const onExit = () => {
      proc.off("exit", onExit);
      resolve();
    };
    proc.on("exit", onExit);
    proc.kill("SIGTERM");

    const fallback = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 5000);

    proc.on("exit", () => clearTimeout(fallback));
  });
}

async function main() {
  if (needsProductionBuild()) {
    runProductionBuild();
  }

  log(
    "start",
    COLOR_INFO,
    `NODE_ENV=production WEB=http://localhost:${WEB_PORT} API=${STREAMING_API_URL} WAF=${process.env["WAF_ENABLED"] ?? "true"}/${process.env["SC_WAF_ENABLED"] ?? "1"}`,
  );

  if (await isPortListening(SC_PORT)) {
    throw new Error(`Port ${SC_PORT} is already in use. Set SC_PORT to a different port.`);
  }
  if (await isPortListening(WEB_PORT)) {
    throw new Error(`Port ${WEB_PORT} is already in use. Set PORT to a different port.`);
  }

  const python = ensureVenv();
  ensureDeps(python);

  const service = createService(python);
  pipeLines(service.stdout, "python", COLOR_PY);
  pipeLines(service.stderr, "python", COLOR_PY);

  try {
    await waitForHealth(`http://127.0.0.1:${SC_PORT}/health`);
    log("python", COLOR_PY, `healthy at http://127.0.0.1:${SC_PORT}`);
  } catch (err) {
    await killProcess(service);
    throw err;
  }

  const web = createWebServer();
  pipeLines(web.stdout, "web", COLOR_WEB);
  pipeLines(web.stderr, "web", COLOR_WEB);

  let shuttingDown = false;
  const shutdown = async (signal, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("start", COLOR_INFO, `received ${signal}, shutting down...`);
    await Promise.all([killProcess(web), killProcess(service)]);
    process.exit(exitCode);
  };

  process.on("SIGINT", () => void shutdown("SIGINT", 0));
  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));

  service.on("exit", (code) => {
    if (!shuttingDown) {
      log("python", COLOR_ERR, `exited unexpectedly with code ${code}`);
      void shutdown("python-exit", 1);
    }
  });
  web.on("exit", (code) => {
    if (!shuttingDown) {
      log("web", COLOR_ERR, `exited unexpectedly with code ${code}`);
      void shutdown("web-exit", 1);
    }
  });
}

main().catch((err) => {
  log("start", COLOR_ERR, err.message);
  process.exit(1);
});
