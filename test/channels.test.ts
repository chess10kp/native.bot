import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pair, runChannels } from "../src/channels.ts";

function setup(t: TestContext, env: Record<string, string>) {
	const home = mkdtempSync(join(tmpdir(), "channels-"));
	const saved = { ...process.env };
	delete process.env.TELEGRAM_BOT_TOKEN;
	delete process.env.DISCORD_BOT_TOKEN;
	Object.assign(process.env, env);
	t.after(() => {
		process.env = saved;
		rmSync(home, { recursive: true, force: true });
	});
	const logs: string[] = [];
	t.mock.method(console, "error", (line: string) => logs.push(line));
	return { home, logs };
}

const dm = (update_id: number, from: number, text: string, over: object = {}) => ({
	update_id,
	message: {
		message_id: update_id,
		date: Math.floor(Date.now() / 1000),
		chat: { id: from, type: "private" },
		from: { id: from, is_bot: false },
		text,
		...over,
	},
});

/** Serves one batch of updates, then stops the runner. */
async function runTelegram(t: TestContext, home: string, updates: object[], reply = async (text: string) => `re ${text}`) {
	const stop = new AbortController();
	const asked: string[] = [];
	const sent: string[] = [];
	let polled = false;
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		if (url.endsWith("/sendMessage")) {
			sent.push(JSON.parse(init.body as string).text);
			return Response.json({ ok: true });
		}
		if (polled) stop.abort();
		const result = polled ? [] : updates;
		polled = true;
		return Response.json({ result });
	});
	await runChannels(
		home,
		(_channel, _user, _id, text) => {
			asked.push(text);
			return reply(text);
		},
		stop.signal,
	);
	return { asked, sent };
}

test("only fresh private messages from paired users reach the bot, once", async (t) => {
	const { home } = setup(t, { TELEGRAM_BOT_TOKEN: "secret" });
	pair(home, "telegram", "7", true);
	const updates = [
		dm(1, 8, "stranger"),
		dm(2, 7, "group", { chat: { id: -5, type: "group" } }),
		dm(3, 7, "before pairing", { date: 1 }),
		dm(4, 7, "hello"),
		dm(4, 7, "hello"),
	];
	assert.deepEqual(await runTelegram(t, home, updates), { asked: ["hello"], sent: ["re hello"] });
	// Redelivery after a restart is not run again.
	assert.deepEqual(await runTelegram(t, home, updates), { asked: [], sent: [] });
});

test("/stop unpairs before any later message", async (t) => {
	const { home } = setup(t, { TELEGRAM_BOT_TOKEN: "secret" });
	pair(home, "telegram", "7", true);
	const { asked, sent } = await runTelegram(t, home, [dm(1, 7, "/stop"), dm(2, 7, "again")]);
	assert.deepEqual(asked, []);
	assert.equal(sent.length, 1);
});

test("failures expose neither internal errors nor the token", async (t) => {
	const { home, logs } = setup(t, { TELEGRAM_BOT_TOKEN: "secret" });
	pair(home, "telegram", "7", true);
	const { sent } = await runTelegram(t, home, [dm(1, 7, "boom")], async () => {
		throw new Error("internal detail");
	});
	t.mock.method(globalThis, "fetch", async (url: string) => {
		throw new Error(`cannot reach ${url}`);
	});
	const stop = new AbortController();
	setImmediate(() => setImmediate(() => stop.abort()));
	await runChannels(home, async () => "", stop.signal);
	assert.equal(sent.length, 1);
	assert.doesNotMatch([...sent, ...logs].join("\n"), /secret|internal detail/);
});

test("pairing rejects usernames and path tricks", (t) => {
	const { home } = setup(t, {});
	for (const user of ["alice", "../7", ""]) assert.throws(() => pair(home, "telegram", user, true));
	assert.throws(() => pair(home, "../telegram", "7", true));
});

test("discord skips history from before pairing and resumes from its cursor", async (t) => {
	const { home } = setup(t, { DISCORD_BOT_TOKEN: "secret" });
	pair(home, "discord", "7", true);
	const snowflake = (ms: number) => String((BigInt(ms) - 1420070400000n) << 22n);
	const messages = [
		{ id: snowflake(Date.now() + 1000), author: { id: "7" }, content: "new" },
		{ id: snowflake(Date.now() - 60_000), author: { id: "7" }, content: "old" },
	];
	const asked: string[] = [];
	for (let run = 0; run < 2; run++) {
		const stop = new AbortController();
		t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
			if (url.endsWith("/users/@me/channels")) return Response.json({ id: "99", type: 1 });
			if (init.method === "POST") return Response.json({});
			setImmediate(() => stop.abort());
			const after = BigInt(new URL(url).searchParams.get("after")!);
			return Response.json(messages.filter((m) => BigInt(m.id) > after));
		});
		await runChannels(
			home,
			async (_channel, _user, _id, text) => {
				asked.push(text);
				return "ok";
			},
			stop.signal,
		);
	}
	assert.deepEqual(asked, ["new"]);
});
