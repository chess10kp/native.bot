#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { backup, DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { openApp } from "./app.ts";
import { pair, runChannels } from "./channels.ts";
import { modelFromEnv } from "./model.ts";
import { defaultTemplate, loadTemplate, readTemplate, writeTemplate } from "./template.ts";
import { serve } from "./web.ts";

const help = `nativebot — run from a bot folder, or set NATIVEBOT_DIR
  init [folder]                    Create a new definition (default: my-bot)
  examples                         Show bundled templates
  preview SOURCE                   Review a folder, GitHub URL or example:NAME
  fork SOURCE [folder]             Import into a new folder, never run it
  export folder                    Share only the current definition
  home                             Print this bot's private state path
  setup [base-url model-id]        Configure an OpenAI-compatible provider
  doctor                           Check provider with one inference request
  chat [message]                   Interactive or single-turn chat
  start                            Serve dashboard, paired DMs and routine drafts
  status                           Show owner history, memory, drafts and approvals
  remember TEXT | forget ID        Manage private memory
  skill NAME on|off                Enable or pause a procedure
  routine NAME on|off | tick       Control recurring drafts or run due tasks
  approve ID | deny ID             Resolve a pending tool request
  pair CHANNEL USER | unpair CHANNEL USER   Manage Telegram or Discord DMs
  backup folder                    Private database and definition snapshot
  restore backup-folder new-folder Recover into a new workspace`;

const examples = fileURLToPath(new URL("../examples/", import.meta.url));
const catalog = ["personal-assistant", "researcher", "code-reviewer", "social-manager", "startup-founder"];

function ownerHome(dir: string) {
  const path = realpathSync(dir);
  const key = createHash("sha256").update(path).digest("hex").slice(0, 24);
  const home = resolve(process.env.NATIVEBOT_HOME || join(homedir(), ".native.bot", key));
  if (home === path || home.startsWith(path + sep)) throw new Error("Keep NATIVEBOT_HOME outside the definition");
  return home;
}

async function copyState(from: string, to: string) {
  const db = new DatabaseSync(join(from, "state.db"), { readOnly: true });
  try {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    const target = join(to, "state.db");
    writeFileSync(target, "", { flag: "wx", mode: 0o600 });
    await backup(db, target);
  } finally { db.close(); }
}

async function main() {
  process.umask(0o077);
  const [cmd, ...args] = process.argv.slice(2);
  const [a, b] = args;
  const dir = resolve(process.env.NATIVEBOT_DIR || ".");
  if (!cmd || ["help", "--help", "-h"].includes(cmd)) return console.log(help);
  if (cmd === "examples") return console.log(catalog.map(n => `example:${n}`).join("\n"));
  if (cmd === "init") {
    const folder = a || "my-bot";
    writeTemplate(folder, defaultTemplate(basename(resolve(folder))));
    return console.log(`Created ${folder}. Enter that directory and run nativebot setup.`);
  }
  if (cmd === "preview" || cmd === "fork") {
    if (!a) throw new Error("Provide a source folder, example:NAME or GitHub URL");
    let source = a;
    if (a.startsWith("example:")) {
      const name = a.slice(8);
      if (!catalog.includes(name)) throw new Error("Unknown example; run nativebot examples");
      source = join(examples, name);
    } else if (a.startsWith("github.com/")) source = `https://${a}`;
    const t = await loadTemplate(source);
    if (cmd === "preview") return console.log(JSON.stringify(t, null, 2));
    writeTemplate(b || "my-bot", t);
    return console.log(`Created ${b || "my-bot"}. Review the files before setup. Skills and routines start paused.`);
  }
  if (cmd === "restore") {
    if (!a || !b) throw new Error("Provide backup and new workspace folders");
    writeTemplate(b, readTemplate(join(a, "definition")));
    await copyState(a, ownerHome(b));
    return console.log("Restored. Reconfigure provider, tools and channel pairings before starting.");
  }
  if (cmd === "export") {
    if (!a) throw new Error("Provide a new destination folder");
    return writeTemplate(a, readTemplate(dir));
  }
  const home = ownerHome(dir);
  if (cmd === "home") return console.log(home);
  if (cmd === "backup") {
    if (!a) throw new Error("Provide a new private backup directory");
    const t = readTemplate(dir);
    mkdirSync(a, { mode: 0o700 });
    writeTemplate(join(a, "definition"), t);
    return copyState(home, a);
  }
  if (cmd === "pair" || cmd === "unpair") {
    readTemplate(dir);
    return pair(home, a, b, cmd === "pair");
  }
  const config = join(home, "model.json");
  if (cmd === "setup") {
    readTemplate(dir);
    let url = a, id = b;
    if (!url || !id) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        url ||= await rl.question("Provider base URL [http://127.0.0.1:11434/v1]: ") || "http://127.0.0.1:11434/v1";
        id ||= await rl.question("Model ID: ");
      } finally { rl.close(); }
    }
    if (!modelFromEnv({ MODEL_BASE_URL: url, MODEL_ID: id, MODEL_API_KEY: process.env.MODEL_API_KEY })) throw new Error("A model ID is required");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(config, JSON.stringify({ url, id }), { mode: 0o600 });
    return console.log(`Configured ${id}. Keys stay in the environment. Use nativebot doctor to test inference.`);
  }
  const saved = existsSync(config) ? JSON.parse(readFileSync(config, "utf8")) : {};
  const url = process.env.MODEL_BASE_URL || saved.url;
  const id = process.env.MODEL_ID || saved.id;
  const infer = ["chat", "tick", "doctor", "start"].includes(cmd);
  const model = infer ? modelFromEnv({ MODEL_BASE_URL: url, MODEL_ID: id, MODEL_API_KEY: process.env.MODEL_API_KEY }) : null;
  if (infer && !model) throw new Error("Run nativebot setup or set MODEL_BASE_URL and MODEL_ID");
  if (cmd === "doctor" && model) {
    readTemplate(dir);
    const result = await model.complete([{ role: "user", content: "Reply with OK." }], 32);
    return console.log(`${id}: ${result.text}`);
  }
  const app = openApp(dir, home, model, id || "Not configured");
  try {
    switch (cmd) {
      case "status": return console.log(JSON.stringify(app.snapshot(), null, 2));
      case "chat": {
        if (args.length) return console.log(await app.action("chat", { text: args.join(" ") }));
        const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "you> " });
        try {
          rl.prompt();
          for await (const text of rl) {
            if (text === "/exit") break;
            if (text.trim()) console.log(await app.action("chat", { text }));
            rl.prompt();
          }
        } finally { rl.close(); }
        break;
      }
      case "tick": return console.log(await app.tick());
      case "skill": case "routine":
        if (!a || !["on", "off"].includes(b)) throw new Error(`Usage: ${cmd} NAME on|off`);
        return console.log(await app.action(cmd, { name: a, enabled: String(b === "on") }));
      case "remember": case "forget": case "approve": case "deny":
        if (!a) throw new Error("Missing argument");
        return console.log(await app.action(cmd, { id: a, text: args.join(" ") }));
      case "start": {
        const ctrl = new AbortController();
        const stop = () => ctrl.abort();
        const server = await serve(app, Number(process.env.PORT ?? 8787), process.env.NATIVEBOT_HOST || "127.0.0.1");
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        async function schedule() {
          while (!ctrl.signal.aborted) {
            await app.tick();
            await sleep(30_000, undefined, { signal: ctrl.signal }).catch(err => { if (!ctrl.signal.aborted) throw err; });
          }
        }
        const tasks = [schedule(), runChannels(home, app.reply, ctrl.signal)];
        try { await Promise.all(tasks); }
        finally {
          stop();
          await Promise.allSettled(tasks);
          await server[Symbol.asyncDispose]();
        }
        break;
      }
      default: throw new Error(help);
    }
  } finally { app.close(); }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
