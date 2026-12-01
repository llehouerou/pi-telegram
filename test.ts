// Bridge tests: a fake pi extension API drives the extension, a fake fetch plays the Telegram Bot API,
// and fake telegram-transcribe / telegram-synthesize scripts sit alone on PATH. Run: npm test
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const HOME = mkdtempSync(join(tmpdir(), "pi-telegram-test-"));
const BIN = join(HOME, "bin");
mkdirSync(BIN);
process.env.HOME = HOME; // read by the extension when it loads
process.env.PATH = BIN;
process.on("exit", () => rmSync(HOME, { recursive: true, force: true }));
const { default: telegramBridge } = await import("./index.ts");

const LAURENT = 42; // allowed user; a private chat id equals the user id
const CONFIG = join(HOME, ".pi", "agent", "telegram.json");

interface Call {
	method: string;
	body: Record<string, unknown>;
	file?: string;
}

function fakeTelegram() {
	const calls: Call[] = [];
	const pending: unknown[] = [];
	let polling = false;
	let wake: (() => void) | undefined;
	let nextMessageId = 1000;
	const reply = (result: unknown) => new Response(JSON.stringify({ ok: true, result }));
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (url.includes("/file/bot")) return new Response("ogg bytes");
		const method = url.slice(url.lastIndexOf("/") + 1);
		const body: Record<string, unknown> = {};
		let file: string | undefined;
		if (init?.body instanceof FormData) {
			for (const [key, value] of init.body) {
				if (typeof value === "string") body[key] = value;
				else file = await value.text();
			}
		} else Object.assign(body, JSON.parse(String(init?.body ?? "{}")));
		if (method === "getUpdates") {
			while (pending.length === 0) {
				polling = true;
				await new Promise<void>((resolve, reject) => {
					wake = resolve;
					init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
				});
			}
			return reply(pending.splice(0));
		}
		if (method === "deleteWebhook") return reply(true);
		calls.push({ method, body, file });
		if (method === "getFile") return reply({ file_path: "voice/file_1.oga" });
		return reply({ message_id: nextMessageId++ });
	}) as typeof fetch;
	let updateId = 0;
	return {
		calls,
		// Calls that leave something in the conversation (drafts and typing are transient).
		sent: () => calls.filter((call) => !["sendMessageDraft", "sendChatAction", "getFile"].includes(call.method)),
		texts: () => calls.filter((call) => call.method === "sendMessage").map((call) => call.body.text),
		// Laurent sends a private message; resolves once the bridge has handled it and polls again.
		async receive(fields: Record<string, unknown>): Promise<number> {
			const id = ++updateId;
			pending.push({ update_id: id, message: { message_id: id, chat: { id: LAURENT, type: "private" }, from: { id: LAURENT, is_bot: false, first_name: "Laurent" }, ...fields } });
			polling = false;
			wake?.();
			while (!polling) await new Promise((resolve) => setTimeout(resolve, 2));
			return id;
		},
	};
}

function fakePi() {
	const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const tools = new Map<string, { execute: (id: string, params: any) => Promise<unknown> }>();
	const prompts: string[] = []; // what the bridge handed to pi through sendUserMessage
	let busy = false;
	const ctx = {
		hasUI: true,
		isIdle: () => !busy,
		abort: () => {},
		ui: { setStatus: () => {}, notify: () => {}, theme: { fg: (_color: string, text: string) => text } },
	} as unknown as ExtensionContext;
	telegramBridge({
		on: (name: string, handler: (event: any, ctx: ExtensionContext) => any) => handlers.set(name, handler),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		sendUserMessage: (content: string | Array<{ type: string; text?: string }>) =>
			prompts.push(typeof content === "string" ? content : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")),
	} as unknown as ExtensionAPI);
	const emit = (name: string, event: Record<string, unknown> = {}) => handlers.get(name)?.({ type: name, ...event }, ctx);
	return {
		prompts,
		tools,
		emit,
		command: (name: string) => commands.get(name)!.handler("", ctx),
		// A run as pi drives it: busy from before_agent_start until its agent_end handlers return.
		// A follow-up drained by the same run starts with agent_start only.
		async start(trigger?: Record<string, unknown>) {
			busy = true;
			if (trigger) await emit("before_agent_start", { systemPrompt: "BASE", ...trigger });
			await emit("agent_start");
		},
		async reply(text: string) {
			const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
			await emit("message_start", { message });
			await emit("message_end", { message });
			await emit("agent_end", { messages: [message] });
		},
		settle() {
			busy = false;
		},
	};
}

const userTurn = (prompt: string) => ({ messageType: "user", prompt });
const customTurn = (text: string) => ({ messageType: "custom", message: { role: "custom", customType: "subagent", content: text, display: true, timestamp: 0 } });

async function bridge(t: TestContext, config: Record<string, unknown> = {}, connect = true) {
	mkdirSync(join(HOME, ".pi", "agent"), { recursive: true });
	writeFileSync(CONFIG, JSON.stringify({ botToken: "123:TEST", allowedUserId: LAURENT, lastUpdateId: 0, ...config }));
	const telegram = fakeTelegram();
	const pi = fakePi();
	await pi.emit("session_start");
	if (connect) await pi.command("telegram-connect");
	t.after(() => pi.emit("session_shutdown"));
	return { telegram, pi };
}

test("the system prompt is the same whatever starts the turn", async (t) => {
	const { pi } = await bridge(t);
	const systemPrompts = [];
	for (const trigger of [userTurn("[telegram] salut"), userTurn("salut"), customTurn("travail rendu")]) {
		const result = await pi.emit("before_agent_start", { systemPrompt: "BASE", ...trigger });
		systemPrompts.push(result?.systemPrompt ?? "BASE");
	}
	assert.equal(new Set(systemPrompts).size, 1);
});

test("a message received during a turn that did not come from Telegram is handled once, in full", async (t) => {
	const { telegram, pi } = await bridge(t);
	await pi.start(customTurn("travail rendu"));
	await telegram.receive({ text: "premier" });
	assert.deepEqual(pi.prompts, []); // pi is busy: the bridge holds the message
	await pi.reply("résultat du sous-agent");
	assert.deepEqual(pi.prompts, ["[telegram] premier"]);
	await pi.start(); // pi drains the follow-up in the same run
	await pi.reply("réponse au premier");
	pi.settle();

	await telegram.receive({ text: "second" });
	assert.deepEqual(pi.prompts, ["[telegram] premier", "[telegram] second"]);
	await pi.start(userTurn("[telegram] second"));
	await pi.reply("réponse au second");
	pi.settle();
	assert.equal(pi.prompts.length, 2);
	const texts = telegram.texts();
	assert.equal(texts.filter((text) => text === "réponse au premier").length, 1);
	assert.equal(texts.filter((text) => text === "réponse au second").length, 1);
});

test("the final reply of a turn that did not come from Telegram goes to the paired chat, with its files", async (t) => {
	const { telegram, pi } = await bridge(t);
	const report = join(HOME, "rapport.pdf");
	writeFileSync(report, "%PDF");
	await pi.start(customTurn("travail rendu"));
	await pi.tools.get("telegram_attach")!.execute("call-1", { paths: [report] });
	await pi.reply("Voici le rapport.");
	pi.settle();
	assert.deepEqual(
		telegram.sent().map((call) => [call.method, call.body.chat_id, call.body.text ?? call.file]),
		[["sendMessage", LAURENT, "Voici le rapport."], ["sendDocument", String(LAURENT), "%PDF"]],
	);
});

test("a session whose bridge is not connected sends nothing to Telegram", async (t) => {
	const { telegram, pi } = await bridge(t, {}, false);
	await pi.start(userTurn("question tapée au terminal"));
	await assert.rejects(pi.tools.get("telegram_attach")!.execute("call-1", { paths: [CONFIG] }));
	await pi.reply("réponse au terminal");
	pi.settle();
	assert.deepEqual(telegram.sent(), []);
});
