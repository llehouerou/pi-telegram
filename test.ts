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
const JOURNAL = join(HOME, ".pi", "agent", "telegram-pending.json");
// Order of what the bridge did: Telegram methods called, and "pi" for each message handed to pi.
const timeline: string[] = [];
// Calls that leave nothing in the conversation: drafts, typing, file lookups.
const TRANSIENT = ["sendMessageDraft", "sendChatAction", "getFile"];

// A fake host command on PATH, written in JavaScript so it needs nothing else on PATH.
function command(t: TestContext, name: string, body: string): void {
	const path = join(BIN, name);
	writeFileSync(path, `#!${process.execPath}\n${body}\n`);
	chmodSync(path, 0o755);
	t.after(() => rmSync(path, { force: true }));
}

interface Call {
	method: string;
	body: Record<string, unknown>;
	file?: string;
}

function fakeTelegram() {
	const calls: Call[] = [];
	const log: string[] = []; // every call in order, with chat actions' answers and drafts' text
	const server: Array<{ update_id: number }> = []; // updates Telegram keeps until a getUpdates offset confirms them
	let polling = false;
	let polls = 0; // getUpdates calls that found nothing and wait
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
			const offset = body.offset as number | undefined;
			while (server.length > 0 && offset !== undefined && server[0].update_id < offset) server.shift();
			while (server.length === 0) {
				polling = true;
				polls++;
				await new Promise<void>((resolve, reject) => {
					wake = resolve;
					init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
				});
			}
			return reply(server.slice(0, body.limit as number));
		}
		if (method === "deleteWebhook") return reply(true);
		calls.push({ method, body, file });
		if (!TRANSIENT.includes(method)) timeline.push(method);
		log.push(method === "sendMessageDraft" ? `sendMessageDraft ${JSON.stringify(body.text)}` : method);
		if (method === "sendChatAction") {
			// A chat action takes network time like any call: Telegram may receive it after a later call is made.
			await new Promise((resolve) => setTimeout(resolve, 300)); // longer than a fake synthesis
			log.push("sendChatAction answered");
		}
		if (method === "getFile") return reply({ file_path: "voice/file_1.oga" });
		return reply({ message_id: nextMessageId++ });
	}) as typeof fetch;
	let updateId = 0;
	return {
		calls,
		log,
		// Calls that leave something in the conversation.
		sent: () => calls.filter((call) => !TRANSIENT.includes(call.method)),
		texts: () => calls.filter((call) => call.method === "sendMessage").map((call) => call.body.text),
		// Laurent sends a private message; resolves once the bridge has handled it and polls again.
		// While no bridge polls (the service is down), Telegram keeps it: pass wait = false.
		async receive(fields: Record<string, unknown>, wait = true): Promise<number> {
			const id = ++updateId;
			server.push({ update_id: id, message: { message_id: id, chat: { id: LAURENT, type: "private" }, from: { id: LAURENT, is_bot: false, first_name: "Laurent" }, ...fields } } as { update_id: number });
			polling = false;
			wake?.();
			while (wait && !polling) await new Promise((resolve) => setTimeout(resolve, 2));
			return id;
		},
		// Resolves once a (re)started bridge has caught up and polls again.
		polls: () => polls,
		async idle(since: number): Promise<void> {
			while (polls <= since) await new Promise((resolve) => setTimeout(resolve, 2));
		},
	};
}

function fakePi() {
	const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const tools = new Map<string, { execute: (id: string, params: any) => Promise<unknown> }>();
	const prompts: string[] = []; // what the bridge handed to pi through sendUserMessage
	let busy = false;
	let compacting = false; // pi's isIdle() is false while a compaction runs
	let compaction: { onComplete?: () => void; onError?: (error: Error) => void } | undefined;
	const ctx = {
		hasUI: true,
		isIdle: () => !busy && !compacting,
		// Like pi: nothing happens yet; the test ends the compaction with finishCompaction().
		compact: (options: { onComplete?: () => void; onError?: (error: Error) => void }) => {
			compacting = true;
			compaction = options;
		},
		abort: () => {},
		ui: { setStatus: () => {}, notify: () => {}, theme: { fg: (_color: string, text: string) => text } },
	} as unknown as ExtensionContext;
	telegramBridge({
		on: (name: string, handler: (event: any, ctx: ExtensionContext) => any) => handlers.set(name, handler),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		sendUserMessage: (content: string | Array<{ type: string; text?: string }>) => {
			prompts.push(typeof content === "string" ? content : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"));
			timeline.push("pi");
		},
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
			if (trigger) await this.absorb(trigger);
		},
		// A message pi hands the model: the one that starts a run, or one it drains into the running one.
		async absorb(trigger: Record<string, unknown>) {
			const message = trigger.message ?? { role: "user", content: [{ type: "text", text: trigger.prompt }] };
			await emit("message_start", { message });
			await emit("message_end", { message });
		},
		// An assistant message streamed as pi does: message_start, message_update, message_end.
		async say(text: string, stopReason = "stop") {
			const message = { role: "assistant", content: [{ type: "text", text }], stopReason };
			await emit("message_start", { message });
			await emit("message_update", { message });
			await emit("message_end", { message });
			return message;
		},
		async reply(text: string) {
			const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
			await emit("message_start", { message });
			await emit("message_end", { message });
			await emit("agent_end", { messages: [message] });
		},
		// pi stopping: the running turn is aborted, then the session shuts down.
		async stop() {
			if (busy) await emit("agent_end", { messages: [{ role: "assistant", content: [], stopReason: "aborted" }] });
			busy = false;
			await emit("session_shutdown");
		},
		// pi 1.6.1 AgentSession.compact(): on success session_compact while still compacting, then idle;
		// on failure idle first, then session_compact_failed. The ctx.compact callback comes last.
		async finishCompaction(ok: boolean) {
			if (ok) {
				await emit("session_compact", { reason: "manual" });
				compacting = false;
				compaction?.onComplete?.();
			} else {
				compacting = false;
				await emit("session_compact_failed", { reason: "manual" });
				compaction?.onError?.(new Error("boom"));
			}
			await new Promise((resolve) => setTimeout(resolve, 5));
		},
		settle() {
			busy = false;
		},
	};
}

const userTurn = (prompt: string) => ({ messageType: "user", prompt });
const customTurn = (text: string) => ({ messageType: "custom", message: { role: "custom", customType: "subagent", content: text, display: true, timestamp: 0 } });

async function bridge(t: TestContext, config: Record<string, unknown> = {}, connect = true) {
	timeline.length = 0;
	mkdirSync(join(HOME, ".pi", "agent"), { recursive: true });
	writeFileSync(CONFIG, JSON.stringify({ botToken: "123:TEST", allowedUserId: LAURENT, lastUpdateId: 0, ...config }));
	rmSync(JOURNAL, { force: true });
	const telegram = fakeTelegram();
	const pi = fakePi();
	await pi.emit("session_start");
	if (connect) await pi.command("telegram-connect");
	t.after(() => pi.emit("session_shutdown"));
	return { telegram, pi };
}

// The service starting again on the same disk and the same Telegram bot.
async function restart(t: TestContext, telegram: ReturnType<typeof fakeTelegram>) {
	const since = telegram.polls();
	const pi = fakePi();
	await pi.emit("session_start");
	await pi.command("telegram-connect");
	t.after(() => pi.emit("session_shutdown"));
	await telegram.idle(since);
	return pi;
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

const voiceNote = { voice: { file_id: "voice-1", mime_type: "audio/ogg" } };

test("a voice note's transcript is echoed in reply to it, before the turn and without the model", async (t) => {
	command(t, "telegram-transcribe", `process.stdout.write("Rappelle-moi d'appeler le garage.\\n");`);
	const { telegram, pi } = await bridge(t);
	const note = await telegram.receive(voiceNote);
	assert.deepEqual(
		telegram.sent().map((call) => [call.method, call.body.text, call.body.reply_parameters]),
		[["sendMessage", "Rappelle-moi d'appeler le garage.", { message_id: note }]],
	);
	assert.deepEqual(timeline, ["sendMessage", "pi"]);
	assert.match(pi.prompts[0], /^\[telegram\]\n\[vocal transcrit\] Rappelle-moi d'appeler le garage\./);
});

test("a voice note that cannot be transcribed is reported in the conversation and starts no turn", async (t) => {
	command(t, "telegram-transcribe", `process.stderr.write("modèle introuvable\\n"); process.exit(1);`);
	const { telegram, pi } = await bridge(t);
	const note = await telegram.receive(voiceNote);
	assert.deepEqual(
		telegram.sent().map((call) => [call.method, call.body.text, call.body.reply_parameters]),
		[["sendMessage", "Note vocale non transcrite : modèle introuvable", { message_id: note }]],
	);
	assert.deepEqual(pi.prompts, []);
});

test("/voix and /texte switch the reply mode without a turn, confirm it, and survive a restart; text is the default", async (t) => {
	const { telegram, pi } = await bridge(t);
	await telegram.receive({ text: "bonjour" });
	assert.deepEqual(pi.prompts, ["[telegram] bonjour"]);
	await pi.start(userTurn(pi.prompts[0]));
	await pi.reply("salut");
	pi.settle();

	await telegram.receive({ text: "/voix" });
	assert.deepEqual(pi.prompts, ["[telegram] bonjour"]);
	assert.equal(telegram.texts().at(-1), "Mode voix : je réponds par des notes vocales.");
	await pi.stop();

	const restarted = await restart(t, telegram);
	await telegram.receive({ text: "bonjour" });
	assert.match(restarted.prompts[0], /^\[telegram\] .*lue à voix haute.*\[à lire\].* bonjour$/s);
	await restarted.start(userTurn(restarted.prompts[0]));
	await restarted.reply("salut");
	restarted.settle();

	await telegram.receive({ text: "/texte" });
	assert.equal(telegram.texts().at(-1), "Mode texte : je réponds par écrit.");
	await telegram.receive({ text: "bonjour" });
	assert.deepEqual(restarted.prompts, [restarted.prompts[0], "[telegram] bonjour"]);
});

// Writes what it was asked to say as the "audio", so a test can read back what was spoken.
const SYNTHESIZE = `const fs = require("node:fs"); fs.writeFileSync(process.argv[2], fs.readFileSync(0));`;
const outgoing = (telegram: ReturnType<typeof fakeTelegram>) =>
	telegram.sent().map((call) => [call.method, call.body.caption ?? call.body.text, call.file]);

async function voiceReply(t: TestContext, reply: string, attach?: string) {
	const { telegram, pi } = await bridge(t, { replyMode: "voice" });
	await telegram.receive({ text: "une question" });
	await pi.start(userTurn(pi.prompts[0]));
	if (attach) await pi.tools.get("telegram_attach")!.execute("call-1", { paths: [attach] });
	await pi.reply(reply);
	pi.settle();
	return telegram;
}

test("in voice mode the reply is a voice note of its spoken text, with that text as caption", async (t) => {
	command(t, "telegram-synthesize", SYNTHESIZE);
	const telegram = await voiceReply(t, "Il est **midi** et le `garage` rappelle demain.");
	const spoken = "Il est midi et le garage rappelle demain.";
	assert.deepEqual(outgoing(telegram), [["sendVoice", spoken, spoken]]);
});

test("a spoken text over the 1024-character caption limit goes without caption, then follows as a text message", async (t) => {
	command(t, "telegram-synthesize", SYNTHESIZE);
	const fits = "a".repeat(1024);
	assert.deepEqual(outgoing(await voiceReply(t, fits)), [["sendVoice", fits, fits]]);
	const tooLong = "a".repeat(1025);
	assert.deepEqual(outgoing(await voiceReply(t, tooLong)), [["sendVoice", undefined, tooLong], ["sendMessage", tooLong, undefined]]);
});

test("in voice mode the part after the marker and the files follow the voice note as written messages", async (t) => {
	command(t, "telegram-synthesize", SYNTHESIZE);
	const plan = join(HOME, "plan.md");
	writeFileSync(plan, "# Plan");
	const telegram = await voiceReply(t, "J'ai trouvé la page du garage.\n[à lire]\nhttps://garage.example/rdv", plan);
	assert.deepEqual(outgoing(telegram), [
		["sendVoice", "J'ai trouvé la page du garage.", "J'ai trouvé la page du garage."],
		["sendMessage", "https://garage.example/rdv", undefined],
		["sendDocument", undefined, "# Plan"],
	]);
});

test("when synthesis fails or is missing, the reply goes as text with a warning", async (t) => {
	const reply = "Il est **midi**.\n[à lire]\nhttps://horloge.example";
	assert.deepEqual(outgoing(await voiceReply(t, reply)), [
		["sendMessage", "⚠️ Synthèse vocale indisponible (telegram-synthesize not found on PATH) : réponse en texte.", undefined],
		["sendMessage", "Il est **midi**.", undefined],
		["sendMessage", "https://horloge.example", undefined],
	]);
	command(t, "telegram-synthesize", `process.stderr.write("chargement…\\npiper ne répond pas\\n"); process.exit(1);`);
	assert.deepEqual(outgoing(await voiceReply(t, reply)).slice(0, 2), [
		["sendMessage", "⚠️ Synthèse vocale indisponible (piper ne répond pas) : réponse en texte.", undefined],
		["sendMessage", "Il est **midi**.", undefined],
	]);
});

const CONVERSATION = ["sendMessage", "sendVoice", "sendDocument", "sendPhoto"];

// Laurent sees the bot as busy only while a turn runs: a chat action or draft (an empty one shows
// "Thinking...") reaching Telegram after the turn's last message would linger with nothing coming.
function assertQuietAfterReply(log: string[]): void {
	const last = log.findLastIndex((step) => CONVERSATION.includes(step));
	assert.ok(log.slice(0, last).includes("sendChatAction"), "typing shows while the turn runs");
	assert.deepEqual(log.slice(last + 1).filter((step) => step.startsWith("sendChatAction") || step.startsWith("sendMessageDraft")), []);
	let actionsInFlight = 0;
	for (const step of log) {
		if (step === "sendChatAction") actionsInFlight++;
		else if (step === "sendChatAction answered") actionsInFlight--;
		else if (CONVERSATION.includes(step)) assert.equal(actionsInFlight, 0, `${step} left while a chat action was in flight`);
	}
}

for (const replyMode of ["text", "voice"]) {
	test(`${replyMode} mode: nothing shows the bot busy once a Telegram turn has replied`, async (t) => {
		command(t, "telegram-synthesize", SYNTHESIZE);
		const { telegram, pi } = await bridge(t, { replyMode });
		await telegram.receive({ text: "une question" });
		await pi.start(userTurn(pi.prompts[0]));
		await pi.reply("Voici la réponse.");
		pi.settle();
		assertQuietAfterReply(telegram.log);
	});

	test(`${replyMode} mode: nothing shows the bot busy once a relayed turn has replied`, async (t) => {
		command(t, "telegram-synthesize", SYNTHESIZE);
		const { telegram, pi } = await bridge(t, { replyMode });
		await pi.start(customTurn("travail rendu"));
		await pi.reply("Le sous-agent a fini.");
		pi.settle();
		assertQuietAfterReply(telegram.log);
	});
}

test("no typing indicator when no turn runs: /voix, /texte, a failed transcription", async (t) => {
	command(t, "telegram-transcribe", `process.exit(1);`);
	const { telegram, pi } = await bridge(t);
	await telegram.receive({ text: "/voix" });
	await telegram.receive({ text: "/texte" });
	await telegram.receive(voiceNote);
	assert.deepEqual(pi.prompts, []);
	assert.equal(telegram.log.includes("sendChatAction"), false);
});

test("messages received, then the service stopped before their turn, are handled once each after the restart, in order", async (t) => {
	const { telegram, pi } = await bridge(t);
	await pi.start(customTurn("travail rendu")); // pi is busy: both messages wait in the bridge's queue
	await telegram.receive({ text: "un" });
	await telegram.receive({ text: "deux" });
	await pi.stop();
	await telegram.receive({ text: "trois" }, false); // sent while the service is down

	const restarted = await restart(t, telegram);
	assert.deepEqual(restarted.prompts, ["[telegram] un"]);
	for (const answer of ["réponse un", "réponse deux", "réponse trois"]) {
		await restarted.start(restarted.prompts.length === 1 ? userTurn(restarted.prompts[0]) : undefined);
		await restarted.reply(answer);
	}
	restarted.settle();
	assert.deepEqual(restarted.prompts, ["[telegram] un", "[telegram] deux", "[telegram] trois"]);
	await restarted.stop();

	const again = await restart(t, telegram);
	assert.deepEqual(again.prompts, []);
});

test("a turn interrupted by the shutdown is replayed at the next start", async (t) => {
	const { telegram, pi } = await bridge(t);
	await telegram.receive({ text: "question longue" });
	await pi.start(userTurn(pi.prompts[0]));
	await pi.stop();
	assert.deepEqual(telegram.texts(), []);

	const restarted = await restart(t, telegram);
	assert.deepEqual(restarted.prompts, ["[telegram] question longue"]);
	await restarted.start(userTurn(restarted.prompts[0]));
	await restarted.reply("réponse complète");
	restarted.settle();
	assert.deepEqual(telegram.texts(), ["réponse complète"]);
});

test("a handled message or command is never handled again after a restart", async (t) => {
	const { telegram, pi } = await bridge(t);
	await telegram.receive({ text: "bonjour" });
	await pi.start(userTurn(pi.prompts[0]));
	await pi.reply("salut");
	pi.settle();
	await telegram.receive({ text: "/voix" });
	await telegram.receive({ text: "stop" });
	await pi.stop();
	const sentBefore = telegram.sent().length;

	const restarted = await restart(t, telegram);
	assert.deepEqual(restarted.prompts, []);
	assert.equal(telegram.sent().length, sentBefore);
});

const RELEVE = "[relève] Écris ta note de relais, commite-la, ne réponds rien d'autre.";

test("a turn whose prompt starts with [relève] sends nothing to Telegram; a message received meanwhile is handled after it", async (t) => {
	command(t, "telegram-synthesize", SYNTHESIZE);
	for (const replyMode of ["text", "voice"]) {
		const { telegram, pi } = await bridge(t, { replyMode });
		await pi.start(userTurn(RELEVE));
		await pi.say("J'écris la note.");
		await telegram.receive({ text: "tu es là ?" });
		await pi.reply("Note commitée.");
		assert.deepEqual(telegram.log, ["sendChatAction"], replyMode); // only the queued message's turn, starting

		assert.equal(pi.prompts.length, 1);
		assert.match(pi.prompts[0], /^\[telegram\] .*tu es là \?$/s);
		await pi.start();
		await pi.reply("Oui.");
		pi.settle();
		assert.deepEqual(outgoing(telegram).map(([method]) => method), [replyMode === "voice" ? "sendVoice" : "sendMessage"]);
	}
});

// pi 1.6.1 (agent-loop.js runLoop) drains a follow-up queued during a run into that same run: the queued
// user message gets message_start/message_end, the model answers it, and one agent_end closes everything.
test("a [relève] prompt drained into a running Telegram turn: Laurent gets his answer, the handover stays silent", async (t) => {
	const { telegram, pi } = await bridge(t);
	await telegram.receive({ text: "question" });
	await pi.start(userTurn(pi.prompts[0]));
	const answer = await pi.say("Réponse à Laurent.");
	const handover = { role: "user", content: [{ type: "text", text: RELEVE }] };
	await pi.emit("message_start", { message: handover });
	await pi.emit("message_end", { message: handover });
	const note = await pi.say("Note commitée.");
	await pi.emit("agent_end", { messages: [answer, handover, note] });
	pi.settle();
	assert.deepEqual(telegram.texts(), ["Réponse à Laurent."]);
	assertQuietAfterReply(telegram.log);

	await pi.stop();
	assert.deepEqual((await restart(t, telegram)).prompts, []); // Laurent's message is done with
});

// pi refuses a prompt while a manual compaction runs (agent-session.js prompt(): "Cannot submit a prompt
// while compaction is in progress"); the bridge must hold Laurent's messages and hand them on after it.
for (const ok of [true, false]) {
	test(`messages received during /compact are handed to pi once the compaction ${ok ? "ends" : "fails"}, in order`, async (t) => {
		const { telegram, pi } = await bridge(t);
		await telegram.receive({ text: "/compact" });
		await telegram.receive({ text: "un" });
		await telegram.receive({ text: "deux" });
		assert.deepEqual(pi.prompts, []);
		await pi.finishCompaction(ok);
		assert.deepEqual(pi.prompts, ["[telegram] un"]);
		await pi.start(userTurn(pi.prompts[0]));
		await pi.reply("réponse un");
		assert.deepEqual(pi.prompts, ["[telegram] un", "[telegram] deux"]);
	});
}

const routine = (name: string) =>
	`[routine] ${name}, prévue le 2026-12-03 à 08:00\nRegarde et dis-moi.\nSi tu n'as rien à dire à Laurent, réponds exactement \`[rien à dire]\` ; sinon ta réponse lui est envoyée telle quelle.`;
const busySignals = (log: string[]) => log.filter((step) => step.startsWith("sendChatAction") || step.startsWith("sendMessageDraft"));

for (const replyMode of ["text", "voice"]) {
	test(`${replyMode} mode: a [routine] turn shows nothing while it runs, then its answer goes out`, async (t) => {
		command(t, "telegram-synthesize", SYNTHESIZE);
		const { telegram, pi } = await bridge(t, { replyMode });
		await pi.start(userTurn(routine("meteo")));
		await pi.say("Je regarde la météo.");
		assert.deepEqual(telegram.log, []);
		await pi.reply("Routine meteo : il va pleuvoir cet après-midi.");
		pi.settle();
		assert.deepEqual(busySignals(telegram.log), []);
		assert.deepEqual(outgoing(telegram), [
			replyMode === "voice"
				? ["sendVoice", "Routine meteo : il va pleuvoir cet après-midi.", "Routine meteo : il va pleuvoir cet après-midi."]
				: ["sendMessage", "Routine meteo : il va pleuvoir cet après-midi.", undefined],
		]);
	});
}

test("a routine answering exactly [rien à dire] sends nothing but its files; the mark among other words goes as is", async (t) => {
	const plan = join(HOME, "releve-prix.csv");
	writeFileSync(plan, "prix");
	const { telegram, pi } = await bridge(t);
	await pi.start(userTurn(routine("prix-velo")));
	await pi.reply("  [rien à dire]\n");
	await pi.start(userTurn(routine("prix-velo")));
	await pi.tools.get("telegram_attach")!.execute("call-1", { paths: [plan] });
	await pi.reply("[rien à dire]");
	await pi.start(userTurn(routine("prix-velo")));
	await pi.reply("Le prix a baissé, donc pas [rien à dire] cette fois.");
	pi.settle();
	assert.deepEqual(outgoing(telegram), [
		["sendDocument", undefined, "prix"],
		["sendMessage", "Le prix a baissé, donc pas [rien à dire] cette fois.", undefined],
	]);
	await pi.stop();
	assert.deepEqual((await restart(t, telegram)).prompts, []);
});

test("a routine's API error is sent like any other turn's", async (t) => {
	const { telegram, pi } = await bridge(t);
	await pi.start(userTurn(routine("meteo")));
	await pi.emit("agent_end", { messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "overloaded" }] });
	pi.settle();
	assert.deepEqual(telegram.texts(), ["overloaded"]);
});

test("a routine drained into Laurent's turn: his answer goes out whole, then the routine's only if it has something to say", async (t) => {
	for (const [answer, expected] of [
		["[rien à dire]", ["Réponse à Laurent."]],
		["Routine meteo : il pleut.", ["Réponse à Laurent.", "Routine meteo : il pleut."]],
	] as const) {
		const { telegram, pi } = await bridge(t);
		await telegram.receive({ text: "question" });
		await pi.start(userTurn(pi.prompts[0]));
		await pi.say("Réponse à Laurent.");
		await pi.absorb(userTurn(routine("meteo")));
		await pi.reply(answer);
		pi.settle();
		assert.deepEqual(telegram.texts(), expected);
		assertQuietAfterReply(telegram.log);
		await pi.stop();
		assert.deepEqual((await restart(t, telegram)).prompts, []); // Laurent's message is done with
	}
});

test("a [home] answer drained into a silent routine is relayed; a [relève] drained into a routine stays silent", async (t) => {
	const { telegram, pi } = await bridge(t);
	await pi.start(userTurn(routine("lumieres")));
	await pi.say("[rien à dire]");
	assert.deepEqual(telegram.log, []);
	await pi.absorb(userTurn("[home] La lumière du salon est allumée."));
	await pi.say("La lumière du salon est restée allumée.");
	await pi.absorb(userTurn(routine("meteo")));
	await pi.say("Routine meteo : il pleut.");
	await pi.absorb(userTurn(RELEVE));
	await pi.reply("Note commitée.");
	pi.settle();
	assert.deepEqual(telegram.texts(), ["La lumière du salon est restée allumée.", "Routine meteo : il pleut."]);
	assertQuietAfterReply(telegram.log);
});
