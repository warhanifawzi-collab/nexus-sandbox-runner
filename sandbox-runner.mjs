import http from "node:http";
import vm from "node:vm";
import { spawn } from "node:child_process";

const PORT = Number(process.env.PORT || 8787);
const TOKEN = String(process.env.SANDBOX_RUNNER_TOKEN || "").trim();
const MAX_BODY_BYTES = 128_000;
const MAX_TIMEOUT_MS = 15_000;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("PAYLOAD_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });
    req.on("error", reject);
  });
}

function runJs(code, stdin, timeoutMs) {
  const startedAt = Date.now();
  const stdoutLines = [];
  const stderrLines = [];

  const sandbox = {
    console: {
      log: (...args) => stdoutLines.push(args.map((a) => typeof a === "string" ? a : JSON.stringify(a)).join(" ")),
      error: (...args) => stderrLines.push(args.map((a) => typeof a === "string" ? a : JSON.stringify(a)).join(" ")),
      warn: (...args) => stderrLines.push(args.map((a) => typeof a === "string" ? a : JSON.stringify(a)).join(" "))
    },
    stdin: String(stdin ?? ""),
    result: undefined
  };

  try {
    const context = vm.createContext(sandbox);
    const script = new vm.Script(code, { timeout: timeoutMs });
    const evalResult = script.runInContext(context, { timeout: timeoutMs });
    const finalResult = sandbox.result !== undefined ? sandbox.result : (evalResult ?? null);

    return {
      ok: true,
      stdout: stdoutLines.join("\n"),
      stderr: stderrLines.join("\n"),
      result: finalResult,
      exitCode: 0,
      timedOut: false,
      durationMs: Date.now() - startedAt
    };
  } catch (err) {
    const timedOut = Boolean(err && /Script execution timed out/i.test(String(err.message || err)));
    return {
      ok: false,
      error: timedOut ? `Timeout dépassé (${timeoutMs} ms)` : String(err?.message || err),
      stdout: stdoutLines.join("\n"),
      stderr: stderrLines.join("\n") || String(err?.stack || err),
      result: null,
      exitCode: timedOut ? 124 : 1,
      timedOut,
      durationMs: Date.now() - startedAt
    };
  }
}

function runPython(code, stdin, timeoutMs) {
  const startedAt = Date.now();
  const pyBin = process.platform === "win32" ? "python" : "python3";

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const child = spawn(pyBin, ["-I", "-c", code], {
      stdio: ["pipe", "pipe", "pipe"]
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      if (stdout.length < 32_000) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < 32_000) stderr += d.toString("utf8");
    });

    if (stdin) {
      try { child.stdin.write(String(stdin)); } catch {}
    }
    try { child.stdin.end(); } catch {}

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        error: `Erreur lancement Python (${pyBin}) : ${err.message}`,
        stdout,
        stderr,
        result: null,
        exitCode: 1,
        timedOut: false,
        durationMs: Date.now() - startedAt
      });
    });

    child.on("close", (codeNum) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const exitCode = timedOut ? 124 : (typeof codeNum === "number" ? codeNum : 1);
      resolve({
        ok: !timedOut && exitCode === 0,
        error: timedOut ? `Timeout dépassé (${timeoutMs} ms)` : (exitCode !== 0 ? `Processus Python terminé avec code ${exitCode}` : null),
        stdout,
        stderr,
        result: null,
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt
      });
    });
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    return sendJson(res, 200, { ok: true, status: "up" });
  }

  if (req.method !== "POST" || req.url !== "/v1/execute") {
    return sendJson(res, 404, { ok: false, error: "Not found" });
  }

  if (TOKEN) {
    const auth = String(req.headers.authorization || "");
    if (auth !== `Bearer ${TOKEN}`) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: err.message });
  }

  const language = String(body.language || "").toLowerCase();
  const code = typeof body.code === "string" ? body.code : "";
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(200, Number(body.timeoutMs) || 5000));

  if (!code.trim()) {
    return sendJson(res, 400, { ok: false, error: "Empty code" });
  }

  if (language === "javascript" || language === "js") {
    return sendJson(res, 200, runJs(code, body.stdin, timeoutMs));
  }

  if (language === "python" || language === "py") {
    const pyRes = await runPython(code, body.stdin, timeoutMs);
    return sendJson(res, 200, pyRes);
  }

  return sendJson(res, 400, { ok: false, error: "Unsupported language" });
});

server.listen(PORT, () => {
  console.log(`Sandbox runner listening on http://localhost:${PORT}`);
});
