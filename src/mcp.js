#!/usr/bin/env node
// `vktech mcp`: a stdio MCP server that lets Claude (Claude Code, Claude
// Desktop chat and Cowork) consult ChatGPT and Grok as co-workers.
//
// Each question goes out with the same redacted context the vktech agent uses:
// the global and folder CLAUDE.md / AGENTS.md files and the memory brief, so
// the co-worker knows the owner's projects and rules. Pass share_context=false
// to send the question alone. No dependencies: JSON-RPC 2.0 over stdin/stdout,
// one message per line (the MCP stdio transport).
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { loadEnv } from "./index.js";
import { ask } from "./providers.js";
import { memoryBrief } from "./memories.js";
import { instructionFiles } from "./agent.js";

loadEnv();

const VERSION = "1.0.0";
const PROTOCOL = "2025-06-18";

const COWORKERS = {
  ask_chatgpt: { modelArg: "openai", name: "ChatGPT", envModel: "OPENAI_MODEL" },
  ask_grok: { modelArg: "grok", name: "Grok", envModel: "XAI_MODEL" },
};

const QUESTION_SCHEMA = {
  type: "object",
  properties: {
    question: { type: "string", description: "What to ask. Include the code, logs or draft it should look at; it cannot read files itself." },
    model: { type: "string", description: "Optional explicit model id (otherwise the vktech default for this provider)." },
    cwd: { type: "string", description: "Optional project folder; its CLAUDE.md / AGENTS.md and memories are added to the context." },
    share_context: { type: "boolean", description: "Send the owner's rules and memory notes with the question (default true). Set false for anything with patient, customer or personal data." },
  },
  required: ["question"],
};

const TOOLS = [
  ...Object.entries(COWORKERS).map(([name, c]) => ({
    name,
    description: `Ask ${c.name} (via the vktech CLI's keys) for a second opinion, review, idea or analysis. It sees the owner's standing rules and memory notes but cannot run tools or read files: paste what it needs into the question. Treat its answer as a co-worker's opinion and verify it.`,
    inputSchema: QUESTION_SCHEMA,
  })),
  {
    name: "ask_coworkers",
    description: "Ask ChatGPT and Grok the same question in parallel and get both answers side by side. Use for a quick consensus or to compare views.",
    inputSchema: QUESTION_SCHEMA,
  },
];

function systemPrompt(name, args) {
  const intro = `You are ${name}, working as a co-worker alongside Claude for the owner. Claude is asking you for a second opinion. Be direct and specific, say when you are unsure, and never invent facts about the owner's systems. You cannot run tools or read files.`;
  if (args.share_context === false) return intro;
  const cwd = args.cwd && existsSync(args.cwd) ? args.cwd : homedir();
  let ctx = "";
  try { ctx += `\n\n${instructionFiles(cwd, Number(process.env.VKTECH_MCP_INSTRUCTIONS_CHARS || 90_000))}`; } catch { /* context is best-effort */ }
  try { const brief = memoryBrief(cwd); if (brief) ctx += `\n\nMemory notes (titles and hints):\n${brief}`; } catch { /* best-effort */ }
  return intro + ctx;
}

// ChatGPT through the `codex` CLI (signed in with the ChatGPT subscription)
// when OPENAI_BACKEND=codex, so no API credits are needed. Runs read-only in
// an empty temp folder (removed afterwards); codex exec has no system-prompt
// flag, so the context goes first in the prompt.
const CODEX_BIN = process.env.CODEX_BIN || "/opt/homebrew/bin/codex";
const useCodex = () => /^codex$/i.test((process.env.OPENAI_BACKEND || "").trim()) && existsSync(CODEX_BIN);

function askCodex({ prompt, system, model, signal }) {
  const dir = mkdtempSync(join(tmpdir(), "vktech-codex-"));
  const out = join(dir, "answer.txt");
  const argv = ["exec", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "-C", dir, "-o", out];
  if (model) argv.push("-m", model);
  argv.push("-");
  return new Promise((resolve, reject) => {
    const child = spawn(CODEX_BIN, argv, { signal, stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
    child.on("error", (e) => { rmSync(dir, { recursive: true, force: true }); reject(e); });
    child.on("close", (code) => {
      let text = "";
      try { text = readFileSync(out, "utf8").trim(); } catch { /* no answer file */ }
      rmSync(dir, { recursive: true, force: true });
      if (code === 0 && text) resolve(text);
      else reject(new Error(`codex exited ${code}: ${err.trim().split("\n").slice(-3).join(" ")}`));
    });
    child.stdin.end(`${system}\n\n---\n\nQuestion from Claude:\n${prompt}`);
  });
}

async function askOne(key, args, signal) {
  const c = COWORKERS[key];
  if (key === "ask_chatgpt" && useCodex()) {
    const model = args.model || process.env.CODEX_MODEL || "";
    const text = await askCodex({ prompt: String(args.question), system: systemPrompt(c.name, args), model, signal });
    return `${c.name} (codex:${model || "ChatGPT plan default"}):\n\n${text}`;
  }
  const res = await ask({
    modelArg: args.model || process.env[c.envModel] || c.modelArg,
    prompt: String(args.question || ""),
    system: systemPrompt(c.name, args),
    signal,
  });
  return `${c.name} (${res.provider}:${res.model}):\n\n${res.text}`;
}

async function callTool(name, args) {
  if (!args || !String(args.question || "").trim()) throw new Error("question is required");
  const signal = AbortSignal.timeout(Number(process.env.VKTECH_MCP_TIMEOUT_MS || 300_000));
  if (COWORKERS[name]) return askOne(name, args, signal);
  if (name === "ask_coworkers") {
    const runs = await Promise.allSettled(Object.keys(COWORKERS).map((k) => askOne(k, args, signal)));
    return runs.map((r, i) => (r.status === "fulfilled" ? r.value : `${Object.values(COWORKERS)[i].name}: error: ${r.reason?.message || r.reason}`)).join("\n\n---\n\n");
  }
  throw new Error(`unknown tool ${name}`);
}

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notifications need no reply
  try {
    if (method === "initialize") {
      return send({ id, result: { protocolVersion: params?.protocolVersion || PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "vktech-coworkers", version: VERSION } } });
    }
    if (method === "ping") return send({ id, result: {} });
    if (method === "tools/list") return send({ id, result: { tools: TOOLS } });
    if (method === "tools/call") {
      try {
        const text = await callTool(params?.name, params?.arguments || {});
        return send({ id, result: { content: [{ type: "text", text }] } });
      } catch (err) {
        return send({ id, result: { isError: true, content: [{ type: "text", text: `error: ${err?.message || err}` }] } });
      }
    }
    return send({ id, error: { code: -32601, message: `method not found: ${method}` } });
  } catch (err) {
    return send({ id, error: { code: -32603, message: String(err?.message || err) } });
  }
}

// stdout is the protocol channel: route stray logging to stderr.
console.log = (...a) => console.error(...a);

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: "parse error" } }); }
  handle(msg);
});
