// Telegram (long polling) and Discord (REST DM polling) adapters. Private DMs from paired
// user ids only. Delivery is at-most-once: a message is recorded before `reply` runs, so a
// crash can drop an answer but never repeats the work behind it.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

type Channel = "telegram" | "discord";
type Reply = (channel: string, user: string, id: string, text: string) => Promise<string>;

interface State {
	/** telegram: `offset`; discord: last handled message id per user */
	cursors: Record<string, string>;
	/** recently handled telegram message ids */
	seen: string[];
	/** when `cursors` was last written */
	at: number;
}

const SEEN_LIMIT = 1000;
const POLL_SECONDS = 30;
const DISCORD_INTERVAL_MS = 3000;
const DISCORD_EPOCH = 1420070400000n;
/** Telegram may restart update ids after a week of silence, making an old offset unsafe. */
const OFFSET_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FAILED = "Sorry, something went wrong while handling that message.";
const STOPPED = "You are unpaired and will get no more replies. The owner can pair you again.";

/** The response fields read here; both APIs are trusted to follow their documented shapes. */
interface TelegramUpdate {
	update_id: number;
	message?: {
		message_id: number;
		date: number;
		chat: { id: number; type: string };
		from?: { id: number; is_bot: boolean };
		text?: string;
	};
}

interface DiscordMessage {
	id: string;
	content?: string;
	author?: { id: string; bot?: boolean };
}

interface ErrorBody {
	retry_after?: number;
	parameters?: { retry_after?: number };
}

class ApiError extends Error {
	status: number;
	retryAfter: number;
	constructor(what: string, status: number, retryAfter = 0) {
		// Never include URLs or response bodies: Telegram URLs carry the token.
		super(`${what} failed (${status || "network error"})`);
		this.status = status;
		this.retryAfter = retryAfter;
	}
}

function pairFile(home: string, channel: string, user: string): string {
	if (channel !== "telegram" && channel !== "discord") throw new Error("channel must be telegram or discord");
	if (!/^[1-9]\d{0,19}$/.test(user)) throw new Error("user must be a numeric user id");
	return join(home, "channels", "paired", channel, user);
}

export function pair(home: string, channel: string, user: string, enabled: boolean): void {
	const file = pairFile(home, channel, user);
	if (!enabled) return rmSync(file, { force: true });
	mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
	try {
		writeFileSync(file, String(Date.now()), { flag: "wx", mode: 0o600 });
	} catch (error) {
		// Already paired: keep the original time so pending messages stay eligible.
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

function readOptional(file: string): string | undefined {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** Pairing time in ms, or undefined when the user is not paired. */
function pairedAt(home: string, channel: Channel, user: string): number | undefined {
	const at = Number(readOptional(pairFile(home, channel, user)));
	return at > 0 ? at : undefined;
}

function pairedUsers(home: string, channel: Channel): string[] {
	try {
		return readdirSync(join(home, "channels", "paired", channel)).filter((name) => /^[1-9]\d{0,19}$/.test(name));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function loadState(home: string, channel: Channel): State {
	// A corrupt file throws rather than resetting, which would replay messages.
	const text = readOptional(join(home, "channels", `${channel}.json`));
	return text === undefined ? { cursors: {}, seen: [], at: 0 } : (JSON.parse(text) as State);
}

function saveState(home: string, channel: Channel, state: State): void {
	mkdirSync(join(home, "channels"), { recursive: true, mode: 0o700 });
	state.at = Date.now();
	const file = join(home, "channels", `${channel}.json`);
	writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
	renameSync(`${file}.tmp`, file);
}

async function request<T>(what: string, url: string, init: RequestInit): Promise<T> {
	let response: Response;
	let body: unknown;
	try {
		response = await fetch(url, init);
		body = await response.json();
	} catch {
		throw new ApiError(what, 0);
	}
	if (response.ok) return body as T;
	const error = body as ErrorBody | null;
	throw new ApiError(what, response.status, Number(error?.parameters?.retry_after ?? error?.retry_after ?? 0));
}

function chunks(text: string, size: number): string[] {
	const parts: string[] = [];
	for (let start = 0; start < text.length; ) {
		let end = Math.min(start + size, text.length);
		// Do not split a surrogate pair.
		if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
		parts.push(text.slice(start, end));
		start = end;
	}
	return parts;
}

/** Retries only rate limits, where the service is known not to have delivered the message. */
async function deliver(send: (part: string) => Promise<unknown>, text: string, limit: number, signal: AbortSignal) {
	for (const part of chunks(text.trim() ? text : "(no reply)", limit)) {
		for (let attempt = 0; ; attempt++) {
			try {
				await send(part);
				break;
			} catch (error) {
				if (!(error instanceof ApiError) || error.status !== 429 || attempt === 3) throw error;
				await sleep((error.retryAfter || 1) * 1000, undefined, { signal });
			}
		}
	}
}

/** Runs one already-recorded message. Never throws, so one message cannot stall the channel. */
async function handle(
	home: string,
	channel: Channel,
	user: string,
	id: string,
	text: string,
	reply: Reply,
	send: (text: string) => Promise<void>,
): Promise<void> {
	try {
		if (/^[/!]stop(@\w+)?$/i.test(text.trim())) {
			pair(home, channel, user, false);
			await send(STOPPED);
			return;
		}
		let answer: string;
		try {
			answer = await reply(channel, user, id, text);
		} catch {
			console.error(`${channel}: reply handler failed for message ${id}`);
			answer = FAILED;
		}
		// The owner may have unpaired the user while the reply was being produced.
		if (pairedAt(home, channel, user) !== undefined) await send(answer);
	} catch (error) {
		console.error(`${channel}: ${error instanceof ApiError ? error.message : "could not send"} for message ${id}`);
	}
}

async function poll(channel: Channel, signal: AbortSignal, step: () => Promise<void>): Promise<void> {
	let delay = 1000;
	while (!signal.aborted) {
		try {
			await step();
			delay = 1000;
		} catch (error) {
			if (signal.aborted) return;
			// Local state errors are not transient; surface them.
			if (!(error instanceof ApiError)) throw error;
			console.error(`${channel}: ${error.message}`);
			if (error.status === 401) return console.error(`${channel}: token rejected, channel stopped`);
			await sleep(Math.max(delay, error.retryAfter * 1000), undefined, { signal }).catch(() => {});
			delay = Math.min(delay * 2, 60_000);
		}
	}
}

function telegram(home: string, token: string, reply: Reply, signal: AbortSignal): Promise<void> {
	const state = loadState(home, "telegram");
	const ignored = new Set<string>();
	const call = <T>(method: string, body: object, abort: AbortSignal) =>
		request<T>(`telegram ${method}`, `https://api.telegram.org/bot${token}/${method}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			signal: abort,
		});

	return poll("telegram", signal, async () => {
		const offset = Date.now() - state.at < OFFSET_TTL_MS ? Number(state.cursors.offset ?? 0) : 0;
		const { result } = await call<{ result: TelegramUpdate[] }>(
			"getUpdates",
			{ offset, timeout: POLL_SECONDS, allowed_updates: ["message"] },
			AbortSignal.any([signal, AbortSignal.timeout((POLL_SECONDS + 10) * 1000)]),
		);
		for (const update of result) {
			if (signal.aborted) return;
			state.cursors.offset = String(update.update_id + 1);
			const message = update.message;
			const from = message?.chat.type === "private" && message.from?.is_bot === false ? message.from : undefined;
			const user = from ? String(from.id) : "";
			const since = from ? pairedAt(home, "telegram", user) : undefined;
			if (from && since === undefined && !ignored.has(user)) {
				ignored.add(user);
				console.error(`telegram: ignored DM from unpaired user ${user}`);
			}
			// Telegram dates are whole seconds; messages sent before pairing are dropped.
			const id = message ? `${message.chat.id}:${message.message_id}` : "";
			const eligible =
				since !== undefined &&
				message?.text !== undefined &&
				message.date >= Math.floor(since / 1000) &&
				!state.seen.includes(id);
			if (eligible) state.seen = [...state.seen.slice(1 - SEEN_LIMIT), id];
			saveState(home, "telegram", state);
			if (!eligible || !message?.text) continue;
			await handle(home, "telegram", user, id, message.text, reply, (text) =>
				deliver(
					(part) => call("sendMessage", { chat_id: message.chat.id, text: part }, AbortSignal.timeout(30_000)),
					text,
					4096,
					signal,
				),
			);
		}
	});
}

function discord(home: string, token: string, reply: Reply, signal: AbortSignal): Promise<void> {
	const state = loadState(home, "discord");
	const dms = new Map<string, string>();
	const call = <T>(what: string, path: string, abort: AbortSignal, body?: object) =>
		request<T>(`discord ${what}`, `https://discord.com/api/v10${path}`, {
			method: body ? "POST" : "GET",
			headers: { authorization: `Bot ${token}`, "content-type": "application/json" },
			body: body && JSON.stringify(body),
			signal: abort,
		});
	const receiving = () => AbortSignal.any([signal, AbortSignal.timeout(30_000)]);

	async function check(user: string, since: number) {
		let dm = dms.get(user);
		if (!dm) {
			const opened = await call<{ id: string; type: number }>("open DM", "/users/@me/channels", receiving(), { recipient_id: user });
			if (opened.type !== 1) throw new ApiError("discord open private DM", 400);
			dm = opened.id;
			dms.set(user, dm);
		}
		// Never read history from before the current pairing.
		const floor = (BigInt(since) - DISCORD_EPOCH) << 22n;
		const stored = BigInt(state.cursors[user] ?? 0);
		const after = stored > floor ? stored : floor;
		const messages = await call<DiscordMessage[]>("read DM", `/channels/${dm}/messages?after=${after}&limit=100`, receiving());
		messages.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
		for (const message of messages) {
			if (signal.aborted || pairedAt(home, "discord", user) !== since) return;
			if (BigInt(message.id) <= after) continue;
			state.cursors[user] = message.id;
			saveState(home, "discord", state);
			if (message.author?.id !== user || message.author.bot || !message.content) continue;
			await handle(home, "discord", user, message.id, message.content, reply, (text) =>
				deliver(
					(part) =>
						call("send DM", `/channels/${dm}/messages`, AbortSignal.timeout(30_000), {
							content: part,
							allowed_mentions: { parse: [] },
						}),
					text,
					2000,
					signal,
				),
			);
		}
	}

	return poll("discord", signal, async () => {
		for (const user of pairedUsers(home, "discord")) {
			const since = pairedAt(home, "discord", user);
			if (signal.aborted || since === undefined) continue;
			try {
				await check(user, since);
			} catch (error) {
				// One unreachable user must not block the rest; rate limits and bad tokens affect all.
				if (!(error instanceof ApiError) || error.status === 401 || error.status === 429) throw error;
				if (!signal.aborted) console.error(`discord: ${error.message} for user ${user}`);
			}
		}
		await sleep(DISCORD_INTERVAL_MS, undefined, { signal }).catch(() => {});
	});
}

export async function runChannels(home: string, reply: Reply, signal: AbortSignal): Promise<void> {
	const { TELEGRAM_BOT_TOKEN, DISCORD_BOT_TOKEN } = process.env;
	const running: Promise<void>[] = [];
	if (TELEGRAM_BOT_TOKEN) running.push(telegram(home, TELEGRAM_BOT_TOKEN, reply, signal));
	if (DISCORD_BOT_TOKEN) running.push(discord(home, DISCORD_BOT_TOKEN, reply, signal));
	await Promise.all(running);
}
