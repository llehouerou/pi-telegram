import { execFile } from "node:child_process";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { homedir } from "node:os";

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface TelegramConfig {
	botToken?: string;
	botUsername?: string;
	botId?: number;
	allowedUserId?: number;
	lastUpdateId?: number;
	replyMode?: "voice" | "text"; // set by /voix and /texte; text when absent
}

interface TelegramApiResponse<T> {
	ok: boolean;
	result?: T;
	description?: string;
	error_code?: number;
}

interface TelegramUser {
	id: number;
	is_bot: boolean;
	first_name: string;
	username?: string;
}

interface TelegramChat {
	id: number;
	type: string;
}

interface TelegramPhotoSize {
	file_id: string;
	file_size?: number;
}

interface TelegramDocument {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramVideo {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramAudio {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramVoice {
	file_id: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramAnimation {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramSticker {
	file_id: string;
	emoji?: string;
}

interface TelegramFileInfo {
	file_id: string;
	fileName: string;
	mimeType?: string;
	isImage: boolean;
	audioMessageId?: number; // voice and audio: the message to transcribe, echoed in reply to it
}

// Transcriber found on PATH: takes an audio file, prints the transcript on stdout.
// The host supplies it (with its model and language); absent or failing, the note starts no turn.
const TRANSCRIBE_COMMAND = "telegram-transcribe";
const TRANSCRIBE_TIMEOUT_MS = 120_000;
// Synthesizer found on PATH: reads the text to say on stdin, writes an OGG/Opus voice note to the path
// given as its only argument, exits non-zero on failure with the reason as the last stderr line.
const SYNTHESIZE_COMMAND = "telegram-synthesize";
const SYNTHESIZE_TIMEOUT_MS = 120_000;

function commandError(command: string, error: Error, stderr: string): Error {
	if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Error(`${command} not found on PATH`);
	return new Error(stderr.trim().split("\n").pop() || error.message);
}

function transcribe(path: string): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(TRANSCRIBE_COMMAND, [path], { timeout: TRANSCRIBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) {
				reject(commandError(TRANSCRIBE_COMMAND, error, String(stderr)));
				return;
			}
			const text = String(stdout).replace(/\s+/g, " ").trim();
			if (text.length === 0) reject(new Error("empty transcript"));
			else resolve(text);
		});
	});
}

function synthesize(text: string, outputPath: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = execFile(SYNTHESIZE_COMMAND, [outputPath], { timeout: SYNTHESIZE_TIMEOUT_MS }, (error, _stdout, stderr) => {
			if (error) reject(commandError(SYNTHESIZE_COMMAND, error, String(stderr)));
			else resolve();
		});
		child.stdin?.on("error", () => {}); // a missing or early-exiting command: the callback above reports it
		child.stdin?.end(text);
	});
}

// What the synthesizer reads aloud: the Markdown the model may still write, without its marks.
function plainSpeech(markdown: string): string {
	return markdown
		.replace(/```[\s\S]*?```/g, "")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^\s*(#{1,6}\s+|>\s?|[-*+]\s+)/gm, "")
		.replace(/[*_`~]/g, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

interface TelegramMessage {
	message_id: number;
	chat: TelegramChat;
	from?: TelegramUser;
	text?: string;
	caption?: string;
	media_group_id?: string;
	photo?: TelegramPhotoSize[];
	document?: TelegramDocument;
	video?: TelegramVideo;
	audio?: TelegramAudio;
	voice?: TelegramVoice;
	animation?: TelegramAnimation;
	sticker?: TelegramSticker;
}

interface TelegramUpdate {
	update_id: number;
	message?: TelegramMessage;
	edited_message?: TelegramMessage;
}

interface TelegramGetFileResult {
	file_path: string;
}

interface TelegramSentMessage {
	message_id: number;
}

interface DownloadedTelegramFile {
	path: string;
	fileName: string;
	isImage: boolean;
	mimeType?: string;
	// Voice and audio messages: what the transcriber produced, or why it failed.
	transcript?: string;
	transcriptError?: string;
}

interface PendingTelegramTurn {
	chatId: number;
	replyToMessageId?: number; // none for a turn that did not come from Telegram
	queuedAttachments: QueuedAttachment[];
	content: Array<TextContent | ImageContent>;
	historyText: string;
	messageIds: number[]; // the Telegram messages it answers, finished in the journal when it ends
	sent?: boolean; // handed to pi; it becomes the active turn at agent_start
	deferred?: boolean; // a routine's part: nothing shows until its answer, which may be SILENCE_MARK
}

type ActiveTelegramTurn = PendingTelegramTurn;

interface QueuedAttachment {
	path: string;
	fileName: string;
}

interface TelegramPreviewState {
	mode: "draft" | "message";
	draftId?: number;
	messageId?: number;
	pendingText: string;
	lastSentText: string;
	flushTimer?: ReturnType<typeof setTimeout>;
}

interface TelegramMediaGroupState {
	messages: TelegramMessage[];
	flushTimer?: ReturnType<typeof setTimeout>;
}

const CONFIG_PATH = join(homedir(), ".pi", "agent", "telegram.json");
const TEMP_DIR = join(homedir(), ".pi", "agent", "tmp", "telegram");
const TELEGRAM_PREFIX = "[telegram]";
// A turn whose prompt starts with this (the nightly handover) is not relayed: no reply, preview or typing.
const SILENT_PREFIX = "[relève]";
// A part started by a routine's prompt shows nothing while it runs; its answer goes out at the end, unless
// it is exactly SILENCE_MARK (blanks aside).
const ROUTINE_PREFIX = "[routine]";
const SILENCE_MARK = "[rien à dire]";

type PartMode = "relay" | "deferred" | "silent";

function modeOf(prompt: string): PartMode {
	if (prompt.startsWith(SILENT_PREFIX)) return "silent";
	if (prompt.startsWith(ROUTINE_PREFIX)) return "deferred";
	return "relay";
}
// In voice mode the reply's spoken part comes first; what follows this marker is sent as text, not read aloud.
const VOICE_MARKER = "[à lire]";
// The only place the model learns the voice-mode form and its marker.
const VOICE_PREFIX = `[réponse vocale : ta réponse sera lue à voix haute. Écris d'abord ce qui se dit, en phrases simples, sans mise en forme. S'il y a des choses à lire plutôt qu'à entendre (liens, code, listes longues), mets-les après une ligne contenant seulement ${VOICE_MARKER} : elles partent en message écrit et ne sont pas lues.]`;
const MAX_MESSAGE_LENGTH = 4096;
// sendVoice caption: "0-1024 characters after entities parsing" (core.telegram.org/bots/api#sendvoice, checked 2026-12-01).
const MAX_CAPTION_LENGTH = 1024;
const MAX_ATTACHMENTS_PER_TURN = 10;
const PREVIEW_THROTTLE_MS = 750;
const TELEGRAM_DRAFT_ID_MAX = 2_147_483_647;
const TELEGRAM_MEDIA_GROUP_DEBOUNCE_MS = 1200;

const SYSTEM_PROMPT_SUFFIX = `

Telegram bridge extension is active.
- Messages forwarded from Telegram are prefixed with "[telegram]".
- [telegram] messages may include local temp file paths for Telegram attachments. Read those files as needed.
- If a [telegram] user asked for a file or generated artifact, use the telegram_attach tool with the local file path so the extension can send it with your next final reply.
- Do not assume mentioning a local file path in plain text will send it to Telegram. Use telegram_attach.`;

function sanitizeFileName(name: string): string {
	return name.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

function guessExtensionFromMime(mimeType: string | undefined, fallback: string): string {
	if (!mimeType) return fallback;
	const normalized = mimeType.toLowerCase();
	if (normalized === "image/jpeg") return ".jpg";
	if (normalized === "image/png") return ".png";
	if (normalized === "image/webp") return ".webp";
	if (normalized === "image/gif") return ".gif";
	if (normalized === "audio/ogg") return ".ogg";
	if (normalized === "audio/mpeg") return ".mp3";
	if (normalized === "audio/wav") return ".wav";
	if (normalized === "video/mp4") return ".mp4";
	if (normalized === "application/pdf") return ".pdf";
	return fallback;
}

function guessMediaType(path: string): string | undefined {
	const ext = extname(path).toLowerCase();
	if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
	if (ext === ".png") return "image/png";
	if (ext === ".webp") return "image/webp";
	if (ext === ".gif") return "image/gif";
	return undefined;
}

function isImageMimeType(mimeType: string | undefined): boolean {
	return mimeType?.toLowerCase().startsWith("image/") ?? false;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function chunkParagraphs(text: string): string[] {
	if (text.length <= MAX_MESSAGE_LENGTH) return [text];

	const normalized = text.replace(/\r\n/g, "\n");
	const paragraphs = normalized.split(/\n\n+/);
	const chunks: string[] = [];
	let current = "";

	const flushCurrent = (): void => {
		if (current.trim().length > 0) chunks.push(current);
		current = "";
	};

	const splitLongBlock = (block: string): string[] => {
		if (block.length <= MAX_MESSAGE_LENGTH) return [block];
		const lines = block.split("\n");
		const lineChunks: string[] = [];
		let lineCurrent = "";
		for (const line of lines) {
			const candidate = lineCurrent.length === 0 ? line : `${lineCurrent}\n${line}`;
			if (candidate.length <= MAX_MESSAGE_LENGTH) {
				lineCurrent = candidate;
				continue;
			}
			if (lineCurrent.length > 0) {
				lineChunks.push(lineCurrent);
				lineCurrent = "";
			}
			if (line.length <= MAX_MESSAGE_LENGTH) {
				lineCurrent = line;
				continue;
			}
			for (let i = 0; i < line.length; i += MAX_MESSAGE_LENGTH) {
				lineChunks.push(line.slice(i, i + MAX_MESSAGE_LENGTH));
			}
		}
		if (lineCurrent.length > 0) lineChunks.push(lineCurrent);
		return lineChunks;
	};

	for (const paragraph of paragraphs) {
		if (paragraph.length === 0) continue;
		const parts = splitLongBlock(paragraph);
		for (const part of parts) {
			const candidate = current.length === 0 ? part : `${current}\n\n${part}`;
			if (candidate.length <= MAX_MESSAGE_LENGTH) {
				current = candidate;
			} else {
				flushCurrent();
				current = part;
			}
		}
	}
	flushCurrent();
	return chunks;
}

async function readConfig(): Promise<TelegramConfig> {
	try {
		const content = await readFile(CONFIG_PATH, "utf8");
		const parsed = JSON.parse(content) as TelegramConfig;
		return parsed;
	} catch {
		return {};
	}
}

async function writeConfig(config: TelegramConfig): Promise<void> {
	await mkdir(join(homedir(), ".pi", "agent"), { recursive: true });
	await writeFile(CONFIG_PATH, JSON.stringify(config, null, "\t") + "\n", "utf8");
}

// Telegram updates received but not finished (their turn has not ended), replayed at the next start.
// Telegram cannot keep them for us: polling for newer updates confirms every older one.
const JOURNAL_PATH = join(homedir(), ".pi", "agent", "telegram-pending.json");

async function readJournal(): Promise<TelegramUpdate[]> {
	try {
		return JSON.parse(await readFile(JOURNAL_PATH, "utf8")) as TelegramUpdate[];
	} catch {
		return [];
	}
}

async function writeJournal(journal: TelegramUpdate[]): Promise<void> {
	await mkdir(join(homedir(), ".pi", "agent"), { recursive: true });
	await writeFile(`${JOURNAL_PATH}.tmp`, JSON.stringify(journal), "utf8");
	await rename(`${JOURNAL_PATH}.tmp`, JOURNAL_PATH); // a crash mid-write leaves the previous journal whole
}

export default function (pi: ExtensionAPI) {
	let config: TelegramConfig = {};
	let pollingController: AbortController | undefined;
	let pollingPromise: Promise<void> | undefined;
	let queuedTelegramTurns: PendingTelegramTurn[] = [];
	let activeTelegramTurn: ActiveTelegramTurn | undefined;
	let typingInterval: ReturnType<typeof setInterval> | undefined;
	let typingInFlight: Promise<void> | undefined;
	let part: { answered: boolean } | undefined; // the current part of the run, until the next message or agent_end
	let partText: string | undefined; // the part's last assistant text: its answer
	let lastMode: PartMode = "relay"; // a run with no new message (a retry) goes on in the last part's mode
	let currentAbort: (() => void) | undefined;
	let preserveQueuedTurnsAsHistory = false;
	let setupInProgress = false;
	let previewState: TelegramPreviewState | undefined;
	let draftSupport: "unknown" | "supported" | "unsupported" = "unknown";
	let nextDraftId = 0;
	const mediaGroups = new Map<string, TelegramMediaGroupState>();
	let journal: TelegramUpdate[] = [];

	async function finishMessages(messageIds: number[]): Promise<void> {
		if (messageIds.length === 0) return;
		journal = journal.filter((update) => !messageIds.includes((update.message ?? update.edited_message)?.message_id ?? -1));
		await writeJournal(journal);
	}

	function isInTurn(messageId: number | undefined): boolean {
		return [activeTelegramTurn, ...queuedTelegramTurns].some((turn) => messageId !== undefined && turn?.messageIds.includes(messageId));
	}

	// Hands the oldest queued turn to pi, once; it becomes the active turn at agent_start.
	function sendNextTurn(ctx: ExtensionContext): void {
		const next = queuedTelegramTurns[0];
		if (!next || next.sent) return;
		next.sent = true;
		startTypingLoop(ctx, next.chatId);
		updateStatus(ctx);
		pi.sendUserMessage(next.content, { deliverAs: "followUp" });
	}

	function allocateDraftId(): number {
		nextDraftId = nextDraftId >= TELEGRAM_DRAFT_ID_MAX ? 1 : nextDraftId + 1;
		return nextDraftId;
	}

	function updateStatus(ctx: ExtensionContext, error?: string): void {
		const theme = ctx.ui.theme;
		const label = theme.fg("accent", "telegram");
		if (error) {
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("error", "error")} ${theme.fg("muted", error)}`);
			return;
		}
		if (!config.botToken) {
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("muted", "not configured")}`);
			return;
		}
		if (!pollingPromise) {
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("muted", "disconnected")}`);
			return;
		}
		if (!config.allowedUserId) {
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("warning", "awaiting pairing")}`);
			return;
		}
		if (activeTelegramTurn || queuedTelegramTurns.length > 0) {
			const queued = queuedTelegramTurns.length > 0 ? theme.fg("muted", ` +${queuedTelegramTurns.length} queued`) : "";
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("accent", "processing")}${queued}`);
			return;
		}
		ctx.ui.setStatus("telegram", `${label} ${theme.fg("success", "connected")}`);
	}

	async function callTelegram<TResponse>(
		method: string,
		body: Record<string, unknown>,
		options?: { signal?: AbortSignal },
	): Promise<TResponse> {
		if (!config.botToken) throw new Error("Telegram bot token is not configured");
		const response = await fetch(`https://api.telegram.org/bot${config.botToken}/${method}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			signal: options?.signal,
		});
			const data = (await response.json()) as TelegramApiResponse<TResponse>;
		if (!data.ok || data.result === undefined) {
			throw new Error(data.description || `Telegram API ${method} failed`);
		}
		return data.result;
	}

	async function callTelegramMultipart<TResponse>(
		method: string,
		fields: Record<string, string>,
		fileField: string,
		filePath: string,
		fileName: string,
		options?: { signal?: AbortSignal },
	): Promise<TResponse> {
		if (!config.botToken) throw new Error("Telegram bot token is not configured");
		const form = new FormData();
		for (const [key, value] of Object.entries(fields)) {
			form.set(key, value);
		}
		const buffer = await readFile(filePath);
		form.set(fileField, new Blob([buffer]), fileName);
		const response = await fetch(`https://api.telegram.org/bot${config.botToken}/${method}`, {
			method: "POST",
			body: form,
			signal: options?.signal,
		});
		const data = (await response.json()) as TelegramApiResponse<TResponse>;
		if (!data.ok || data.result === undefined) {
			throw new Error(data.description || `Telegram API ${method} failed`);
		}
		return data.result;
	}

	async function downloadTelegramFile(fileId: string, suggestedName: string): Promise<string> {
		if (!config.botToken) throw new Error("Telegram bot token is not configured");
		const file = await callTelegram<TelegramGetFileResult>("getFile", { file_id: fileId });
		await mkdir(TEMP_DIR, { recursive: true });
		const targetPath = join(TEMP_DIR, `${Date.now()}-${sanitizeFileName(suggestedName)}`);
		const response = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${file.file_path}`);
		if (!response.ok) throw new Error(`Failed to download Telegram file: ${response.status}`);
		const arrayBuffer = await response.arrayBuffer();
		await writeFile(targetPath, Buffer.from(arrayBuffer));
		return targetPath;
	}

	function startTypingLoop(ctx: ExtensionContext, chatId?: number): void {
		const targetChatId = chatId ?? activeTelegramTurn?.chatId;
		if (typingInterval || targetChatId === undefined) return;

		const sendTyping = (): void => {
			typingInFlight = callTelegram("sendChatAction", { chat_id: targetChatId, action: "typing" }).then(
				() => undefined,
				(error) => updateStatus(ctx, `typing failed: ${error instanceof Error ? error.message : String(error)}`),
			);
		};

		sendTyping();
		typingInterval = setInterval(sendTyping, 4000);
	}

	// Waits for a chat action still in flight: reaching Telegram after the reply, it would show typing for ~5 s.
	async function stopTypingLoop(): Promise<void> {
		if (typingInterval) clearInterval(typingInterval);
		typingInterval = undefined;
		await typingInFlight;
	}

	function isAssistantMessage(message: AgentMessage): boolean {
		return (message as unknown as { role?: string }).role === "assistant";
	}

	function getMessageText(message: AgentMessage): string {
		const value = message as unknown as Record<string, unknown>;
		const content = Array.isArray(value.content) ? value.content : [];
		return content
			.filter((block): block is { type: string; text?: string } => typeof block === "object" && block !== null && "type" in block)
			.filter((block) => block.type === "text" && typeof block.text === "string")
			.map((block) => block.text as string)
			.join("")
			.trim();
	}

	// No empty draft to clear it: an empty sendMessageDraft shows a "Thinking..." placeholder.
	// A draft goes away when the bot sends a message, or by itself after about 30 s.
	function clearPreview(): void {
		if (previewState?.flushTimer) clearTimeout(previewState.flushTimer);
		previewState = undefined;
	}

	async function flushPreview(chatId: number): Promise<void> {
		const state = previewState;
		if (!state) return;
		state.flushTimer = undefined;
		const text = state.pendingText.trim();
		if (!text || text === state.lastSentText) return;
		const truncated = text.length > MAX_MESSAGE_LENGTH ? text.slice(0, MAX_MESSAGE_LENGTH) : text;

		if (draftSupport !== "unsupported") {
			const draftId = state.draftId ?? allocateDraftId();
			state.draftId = draftId;
			try {
				await callTelegram("sendMessageDraft", { chat_id: chatId, draft_id: draftId, text: truncated });
				draftSupport = "supported";
				state.mode = "draft";
				state.lastSentText = truncated;
				return;
			} catch {
				draftSupport = "unsupported";
			}
		}

		if (state.messageId === undefined) {
			const sent = await callTelegram<TelegramSentMessage>("sendMessage", { chat_id: chatId, text: truncated });
			state.messageId = sent.message_id;
			state.mode = "message";
			state.lastSentText = truncated;
			return;
		}
		await callTelegram("editMessageText", { chat_id: chatId, message_id: state.messageId, text: truncated });
		state.mode = "message";
		state.lastSentText = truncated;
	}

	function schedulePreviewFlush(chatId: number): void {
		if (!previewState || previewState.flushTimer) return;
		previewState.flushTimer = setTimeout(() => {
			void flushPreview(chatId);
		}, PREVIEW_THROTTLE_MS);
	}

	async function finalizePreview(chatId: number): Promise<boolean> {
		const state = previewState;
		if (!state) return false;
		await flushPreview(chatId);
		const finalText = (state.pendingText.trim() || state.lastSentText).trim();
		if (!finalText) {
			clearPreview();
			return false;
		}
		if (state.mode === "draft") {
			await callTelegram<TelegramSentMessage>("sendMessage", { chat_id: chatId, text: finalText });
			clearPreview();
			return true;
		}
		previewState = undefined;
		return state.messageId !== undefined;
	}

	async function sendTextReply(chatId: number, _replyToMessageId: number | undefined, text: string): Promise<number | undefined> {
		const chunks = chunkParagraphs(text);
		let lastMessageId: number | undefined;
		for (const chunk of chunks) {
			const sent = await callTelegram<TelegramSentMessage>("sendMessage", {
				chat_id: chatId,
				text: chunk,
			});
			lastMessageId = sent.message_id;
		}
		return lastMessageId;
	}

	async function sendQueuedAttachments(turn: ActiveTelegramTurn): Promise<void> {
		for (const attachment of turn.queuedAttachments) {
			try {
				const mediaType = guessMediaType(attachment.path);
				const method = mediaType ? "sendPhoto" : "sendDocument";
				const fieldName = mediaType ? "photo" : "document";
				await callTelegramMultipart<TelegramSentMessage>(
					method,
					{
						chat_id: String(turn.chatId),
					},
					fieldName,
					attachment.path,
					attachment.fileName,
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				await sendTextReply(turn.chatId, turn.replyToMessageId, `Failed to send attachment ${attachment.fileName}: ${message}`);
			}
		}
	}

	function extractAssistantText(messages: AgentMessage[]): { text?: string; stopReason?: string; errorMessage?: string } {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i] as unknown as Record<string, unknown>;
			if (message.role !== "assistant") continue;
			const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
			const errorMessage = typeof message.errorMessage === "string" ? message.errorMessage : undefined;
			const content = Array.isArray(message.content) ? message.content : [];
			const text = content
				.filter((block): block is { type: string; text?: string } => typeof block === "object" && block !== null && "type" in block)
				.filter((block) => block.type === "text" && typeof block.text === "string")
				.map((block) => block.text as string)
				.join("")
				.trim();
			return { text: text || undefined, stopReason, errorMessage };
		}
		return {};
	}

	function collectTelegramFileInfos(messages: TelegramMessage[]): TelegramFileInfo[] {
		const files: TelegramFileInfo[] = [];
		for (const message of messages) {
			if (Array.isArray(message.photo) && message.photo.length > 0) {
				const photo = [...message.photo].sort((a, b) => (a.file_size ?? 0) - (b.file_size ?? 0)).pop();
				if (photo) {
					files.push({
						file_id: photo.file_id,
						fileName: `photo-${message.message_id}.jpg`,
						mimeType: "image/jpeg",
						isImage: true,
					});
				}
			}
			if (message.document) {
				const fileName = message.document.file_name || `document-${message.message_id}${guessExtensionFromMime(message.document.mime_type, "")}`;
				files.push({
					file_id: message.document.file_id,
					fileName,
					mimeType: message.document.mime_type,
					isImage: isImageMimeType(message.document.mime_type),
				});
			}
			if (message.video) {
				const fileName = message.video.file_name || `video-${message.message_id}${guessExtensionFromMime(message.video.mime_type, ".mp4")}`;
				files.push({
					file_id: message.video.file_id,
					fileName,
					mimeType: message.video.mime_type,
					isImage: false,
				});
			}
			if (message.audio) {
				const fileName = message.audio.file_name || `audio-${message.message_id}${guessExtensionFromMime(message.audio.mime_type, ".mp3")}`;
				files.push({
					file_id: message.audio.file_id,
					fileName,
					mimeType: message.audio.mime_type,
					isImage: false,
					audioMessageId: message.message_id,
				});
			}
			if (message.voice) {
				files.push({
					file_id: message.voice.file_id,
					fileName: `voice-${message.message_id}${guessExtensionFromMime(message.voice.mime_type, ".ogg")}`,
					mimeType: message.voice.mime_type,
					isImage: false,
					audioMessageId: message.message_id,
				});
			}
			if (message.animation) {
				const fileName = message.animation.file_name || `animation-${message.message_id}${guessExtensionFromMime(message.animation.mime_type, ".mp4")}`;
				files.push({
					file_id: message.animation.file_id,
					fileName,
					mimeType: message.animation.mime_type,
					isImage: false,
				});
			}
			if (message.sticker) {
				files.push({
					file_id: message.sticker.file_id,
					fileName: `sticker-${message.message_id}.webp`,
					mimeType: "image/webp",
					isImage: true,
				});
			}
		}
		return files;
	}

	async function buildTelegramFiles(messages: TelegramMessage[]): Promise<DownloadedTelegramFile[]> {
		const downloaded: DownloadedTelegramFile[] = [];
		for (const file of collectTelegramFileInfos(messages)) {
			const path = await downloadTelegramFile(file.file_id, file.fileName);
			const entry: DownloadedTelegramFile = { path, fileName: file.fileName, isImage: file.isImage, mimeType: file.mimeType };
			if (file.audioMessageId !== undefined) {
				// Async child process: pi stays responsive; the poll loop awaits it like the download, keeping turn order.
				try {
					entry.transcript = await transcribe(path);
				} catch (error) {
					entry.transcriptError = error instanceof Error ? error.message : String(error);
				}
				// Echoed in reply to the note so the conversation reads without listening; no model call.
				const echo = entry.transcript ?? `Note vocale non transcrite : ${entry.transcriptError}`;
				for (const chunk of chunkParagraphs(echo)) {
					await callTelegram("sendMessage", { chat_id: messages[0].chat.id, text: chunk, reply_parameters: { message_id: file.audioMessageId } });
				}
			}
			downloaded.push(entry);
		}
		return downloaded;
	}

	async function promptForConfig(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI || setupInProgress) return;
		setupInProgress = true;
		try {
			const token = await ctx.ui.input("Telegram bot token", "123456:ABCDEF...");
			if (!token) return;

			const nextConfig: TelegramConfig = { ...config, botToken: token.trim() };
			const response = await fetch(`https://api.telegram.org/bot${nextConfig.botToken}/getMe`);
			const data = (await response.json()) as TelegramApiResponse<TelegramUser>;
			if (!data.ok || !data.result) {
				ctx.ui.notify(data.description || "Invalid Telegram bot token", "error");
				return;
			}

			nextConfig.botId = data.result.id;
			nextConfig.botUsername = data.result.username;
			config = nextConfig;
			await writeConfig(config);
			ctx.ui.notify(`Telegram bot connected: @${config.botUsername ?? "unknown"}`, "info");
			ctx.ui.notify("Send /start to your bot in Telegram to pair this extension with your account.", "info");
			await startPolling(ctx);
			updateStatus(ctx);
		} finally {
			setupInProgress = false;
		}
	}

	async function stopPolling(): Promise<void> {
		await stopTypingLoop();
		pollingController?.abort();
		pollingController = undefined;
		await pollingPromise?.catch(() => undefined);
		pollingPromise = undefined;
	}

	// One line per transcribed voice/audio file (a failed one starts no turn).
	function transcriptLines(files: DownloadedTelegramFile[]): string {
		return files
			.map((file) => {
				if (file.transcript) return `[vocal transcrit] ${file.transcript}`;
				return "";
			})
			.filter((line) => line.length > 0)
			.join("\n");
	}

	function formatTelegramHistoryText(rawText: string, files: DownloadedTelegramFile[]): string {
		const spoken = transcriptLines(files);
		let summary = [rawText, spoken].filter((part) => part.length > 0).join("\n") || "(no text)";
		if (files.length > 0) {
			summary += `\nAttachments:`;
			for (const file of files) {
				summary += `\n- ${file.path}`;
			}
		}
		return summary;
	}

	async function createTelegramTurn(
		messages: TelegramMessage[],
		files: DownloadedTelegramFile[],
		historyTurns: PendingTelegramTurn[] = [],
	): Promise<PendingTelegramTurn> {
		const firstMessage = messages[0];
		if (!firstMessage) throw new Error("Missing Telegram message for turn creation");
		const rawText = messages.map((message) => (message.text || message.caption || "").trim()).filter(Boolean).join("\n\n");
		const content: Array<TextContent | ImageContent> = [];
		let prompt = config.replyMode === "voice" ? `${TELEGRAM_PREFIX} ${VOICE_PREFIX}` : TELEGRAM_PREFIX;

		if (historyTurns.length > 0) {
			prompt += `\n\nEarlier Telegram messages arrived after an aborted turn. Treat them as prior user messages, in order:`;
			for (const [index, turn] of historyTurns.entries()) {
				prompt += `\n\n${index + 1}. ${turn.historyText}`;
			}
			prompt += `\n\nCurrent Telegram message:`;
		}

		if (rawText.length > 0) {
			prompt += historyTurns.length > 0 ? `\n${rawText}` : ` ${rawText}`;
		}
		const spoken = transcriptLines(files);
		if (spoken.length > 0) {
			prompt += `\n${spoken}`;
		}
		if (files.length > 0) {
			prompt += `\n\nTelegram attachments were saved locally:`;
			for (const file of files) {
				prompt += `\n- ${file.path}`;
			}
		}
		content.push({ type: "text", text: prompt });

		for (const file of files) {
			if (!file.isImage) continue;
			const mediaType = file.mimeType || guessMediaType(file.path);
			if (!mediaType) continue;
			const buffer = await readFile(file.path);
			content.push({
				type: "image",
				data: buffer.toString("base64"),
				mimeType: mediaType,
			});
		}

		return {
			chatId: firstMessage.chat.id,
			replyToMessageId: firstMessage.message_id,
			queuedAttachments: [],
			content,
			historyText: formatTelegramHistoryText(rawText, files),
			messageIds: [...historyTurns.flatMap((turn) => turn.messageIds), ...messages.map((message) => message.message_id)],
		};
	}

	// Messages that start no turn (commands, a failed transcription) are done with once handled.
	async function dispatchAndFinish(messages: TelegramMessage[], ctx: ExtensionContext): Promise<void> {
		if (!(await dispatchAuthorizedTelegramMessages(messages, ctx))) await finishMessages(messages.map((message) => message.message_id));
	}

	async function dispatchAuthorizedTelegramMessages(messages: TelegramMessage[], ctx: ExtensionContext): Promise<PendingTelegramTurn | undefined> {
		const firstMessage = messages[0];
		if (!firstMessage) return;
		const rawText = messages.map((message) => (message.text || message.caption || "").trim()).find((text) => text.length > 0) || "";
		const lower = rawText.toLowerCase();

		if (lower === "stop" || lower === "/stop") {
			if (currentAbort) {
				if (queuedTelegramTurns.length > 0) {
					preserveQueuedTurnsAsHistory = true;
				}
				if (activeTelegramTurn) await finishMessages(activeTelegramTurn.messageIds); // Laurent dropped it: not replayed
				currentAbort();
				updateStatus(ctx);
				await sendTextReply(firstMessage.chat.id, firstMessage.message_id, "Aborted current turn.");
			} else {
				await sendTextReply(firstMessage.chat.id, firstMessage.message_id, "No active turn.");
			}
			return;
		}

		if (lower === "/compact") {
			if (!ctx.isIdle()) {
				await sendTextReply(firstMessage.chat.id, firstMessage.message_id, "Cannot compact while pi is busy. Send \"stop\" first.");
				return;
			}
			ctx.compact({
				onComplete: () => {
					void sendTextReply(firstMessage.chat.id, firstMessage.message_id, "Compaction completed.");
				},
				onError: (error) => {
					const message = error instanceof Error ? error.message : String(error);
					void sendTextReply(firstMessage.chat.id, firstMessage.message_id, `Compaction failed: ${message}`);
				},
			});
			await sendTextReply(firstMessage.chat.id, firstMessage.message_id, "Compaction started.");
			return;
		}

		if (lower === "/status") {
			let totalInput = 0;
			let totalOutput = 0;
			let totalCacheRead = 0;
			let totalCacheWrite = 0;
			let totalCost = 0;

			for (const entry of ctx.sessionManager.getEntries()) {
				if (entry.type !== "message" || entry.message.role !== "assistant") continue;
				totalInput += entry.message.usage.input;
				totalOutput += entry.message.usage.output;
				totalCacheRead += entry.message.usage.cacheRead;
				totalCacheWrite += entry.message.usage.cacheWrite;
				totalCost += entry.message.usage.cost.total;
			}

			const usage = ctx.getContextUsage();
			const lines: string[] = [];
			if (ctx.model) {
				lines.push(`Model: ${ctx.model.provider}/${ctx.model.id}`);
			}
			const tokenParts: string[] = [];
			if (totalInput) tokenParts.push(`↑${formatTokens(totalInput)}`);
			if (totalOutput) tokenParts.push(`↓${formatTokens(totalOutput)}`);
			if (totalCacheRead) tokenParts.push(`R${formatTokens(totalCacheRead)}`);
			if (totalCacheWrite) tokenParts.push(`W${formatTokens(totalCacheWrite)}`);
			if (tokenParts.length > 0) {
				lines.push(`Usage: ${tokenParts.join(" ")}`);
			}
			const usingSubscription = ctx.model ? ctx.modelRegistry.isUsingOAuth(ctx.model) : false;
			if (totalCost || usingSubscription) {
				lines.push(`Cost: $${totalCost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`);
			}
			if (usage) {
				const contextWindow = usage.contextWindow ?? ctx.model?.contextWindow ?? 0;
				const percent = usage.percent !== null ? `${usage.percent.toFixed(1)}%` : "?";
				lines.push(`Context: ${percent}/${formatTokens(contextWindow)}`);
			} else {
				lines.push("Context: unknown");
			}
			if (lines.length === 0) {
				lines.push("No usage data yet.");
			}
			await sendTextReply(firstMessage.chat.id, firstMessage.message_id, lines.join("\n"));
			return;
		}

		if (lower === "/voix" || lower === "/texte") {
			config.replyMode = lower === "/voix" ? "voice" : "text";
			await writeConfig(config);
			const confirmation = config.replyMode === "voice" ? "Mode voix : je réponds par des notes vocales." : "Mode texte : je réponds par écrit.";
			await sendTextReply(firstMessage.chat.id, firstMessage.message_id, confirmation);
			return;
		}

		if (lower === "/help" || lower === "/start") {
			await sendTextReply(
				firstMessage.chat.id,
				firstMessage.message_id,
				`Send me a message and I will forward it to pi. Commands: /status, /compact, /voix, /texte, stop.`,
			);
			if (config.allowedUserId === undefined && firstMessage.from) {
				config.allowedUserId = firstMessage.from.id;
				await writeConfig(config);
				updateStatus(ctx);
			}
			return;
		}

		const files = await buildTelegramFiles(messages);
		if (files.some((file) => file.transcriptError !== undefined)) return; // already reported in the conversation
		const historyTurns = preserveQueuedTurnsAsHistory ? queuedTelegramTurns.splice(0) : [];
		preserveQueuedTurnsAsHistory = false;
		const turn = await createTelegramTurn(messages, files, historyTurns);
		queuedTelegramTurns.push(turn);
		if (ctx.isIdle()) sendNextTurn(ctx);
		return turn;
	}

	async function handleAuthorizedTelegramMessage(message: TelegramMessage, ctx: ExtensionContext): Promise<void> {
		if (message.media_group_id) {
			const key = `${message.chat.id}:${message.media_group_id}`;
			const existing = mediaGroups.get(key) ?? { messages: [] };
			existing.messages.push(message);
			if (existing.flushTimer) clearTimeout(existing.flushTimer);
			existing.flushTimer = setTimeout(() => {
				const state = mediaGroups.get(key);
				mediaGroups.delete(key);
				if (!state) return;
				void dispatchAndFinish(state.messages, ctx);
			}, TELEGRAM_MEDIA_GROUP_DEBOUNCE_MS);
			mediaGroups.set(key, existing);
			return;
		}

		await dispatchAndFinish([message], ctx);
	}

	async function handleUpdate(update: TelegramUpdate, ctx: ExtensionContext): Promise<void> {
		const message = update.message || update.edited_message;
		if (!message) return;
		if (message.chat.type !== "private" || !message.from || message.from.is_bot) return finishMessages([message.message_id]);

		if (config.allowedUserId === undefined) {
			config.allowedUserId = message.from.id;
			await writeConfig(config);
			updateStatus(ctx);
			await sendTextReply(message.chat.id, message.message_id, "Telegram bridge paired with this account.");
		}

		if (message.from.id !== config.allowedUserId) {
			await sendTextReply(message.chat.id, message.message_id, "This bot is not authorized for your account.");
			return finishMessages([message.message_id]);
		}

		await handleAuthorizedTelegramMessage(message, ctx);
	}

	async function pollLoop(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
		if (!config.botToken) return;

		try {
			await callTelegram("deleteWebhook", { drop_pending_updates: false }, { signal });
		} catch {
			// ignore
		}

		if (config.lastUpdateId === undefined) {
			try {
				const updates = await callTelegram<TelegramUpdate[]>("getUpdates", { offset: -1, limit: 1, timeout: 0 }, { signal });
				const last = updates.at(-1);
				if (last) {
					config.lastUpdateId = last.update_id;
					await writeConfig(config);
				}
			} catch {
				// ignore
			}
		}

		// Received before the last stop but not finished: handled again, in order, before anything new.
		journal = await readJournal();
		for (const update of journal) {
			if (isInTurn((update.message ?? update.edited_message)?.message_id)) continue; // still queued in this process
			try {
				await handleUpdate(update, ctx);
			} catch (error) {
				updateStatus(ctx, error instanceof Error ? error.message : String(error));
			}
		}

		while (!signal.aborted) {
			try {
				const updates = await callTelegram<TelegramUpdate[]>(
					"getUpdates",
					{
						offset: config.lastUpdateId !== undefined ? config.lastUpdateId + 1 : undefined,
						limit: 10,
						timeout: 30,
						allowed_updates: ["message", "edited_message"],
					},
					{ signal },
				);
				for (const update of updates) {
					// Journaled before the offset confirms it to Telegram; one already journaled was replayed above.
					const replayed = journal.some((entry) => entry.update_id === update.update_id);
					if (!replayed) {
						journal.push(update);
						await writeJournal(journal);
					}
					config.lastUpdateId = update.update_id;
					await writeConfig(config);
					if (!replayed) await handleUpdate(update, ctx);
				}
			} catch (error) {
				if (signal.aborted) return;
				if (error instanceof DOMException && error.name === "AbortError") return;
				const message = error instanceof Error ? error.message : String(error);
				updateStatus(ctx, message);
				await new Promise((resolve) => setTimeout(resolve, 3000));
				updateStatus(ctx);
			}
		}
	}

	async function startPolling(ctx: ExtensionContext): Promise<void> {
		if (!config.botToken || pollingPromise) return;
		pollingController = new AbortController();
		pollingPromise = pollLoop(ctx, pollingController.signal).finally(() => {
			pollingPromise = undefined;
			pollingController = undefined;
			updateStatus(ctx);
		});
		updateStatus(ctx);
	}

	pi.registerTool({
		name: "telegram_attach",
		label: "Telegram Attach",
		description: "Queue one or more local files to be sent with the next Telegram reply.",
		promptSnippet: "Queue local files to be sent with the next Telegram reply.",
		promptGuidelines: [
			"When handling a [telegram] message and the user asked for a file or generated artifact, call telegram_attach with the local path instead of only mentioning the path in text.",
		],
		parameters: Type.Object({
			paths: Type.Array(Type.String({ description: "Local file path to attach" }), { minItems: 1, maxItems: MAX_ATTACHMENTS_PER_TURN }),
		}),
		async execute(_toolCallId, params) {
			if (!activeTelegramTurn) {
				throw new Error("telegram_attach can only be used while replying to an active Telegram turn");
			}
			const added: string[] = [];
			for (const inputPath of params.paths) {
				const stats = await stat(inputPath);
				if (!stats.isFile()) {
					throw new Error(`Not a file: ${inputPath}`);
				}
				if (activeTelegramTurn.queuedAttachments.length >= MAX_ATTACHMENTS_PER_TURN) {
					throw new Error(`Attachment limit reached (${MAX_ATTACHMENTS_PER_TURN})`);
				}
				activeTelegramTurn.queuedAttachments.push({ path: inputPath, fileName: basename(inputPath) });
				added.push(inputPath);
			}
			return {
				content: [{ type: "text", text: `Queued ${added.length} Telegram attachment(s).` }],
				details: { paths: added },
			};
		},
	});

	pi.registerCommand("telegram-setup", {
		description: "Configure Telegram bot token",
		handler: async (_args, ctx) => {
			await promptForConfig(ctx);
		},
	});

	pi.registerCommand("telegram-status", {
		description: "Show Telegram bridge status",
		handler: async (_args, ctx) => {
			const status = [
				`bot: ${config.botUsername ? `@${config.botUsername}` : "not configured"}`,
				`allowed user: ${config.allowedUserId ?? "not paired"}`,
				`polling: ${pollingPromise ? "running" : "stopped"}`,
				`active telegram turn: ${activeTelegramTurn ? "yes" : "no"}`,
				`queued telegram turns: ${queuedTelegramTurns.length}`,
			];
			ctx.ui.notify(status.join(" | "), "info");
		},
	});

	pi.registerCommand("telegram-connect", {
		description: "Start the Telegram bridge in this pi session",
		handler: async (_args, ctx) => {
			config = await readConfig();
			if (!config.botToken) {
				await promptForConfig(ctx);
				return;
			}
			await startPolling(ctx);
			updateStatus(ctx);
		},
	});

	pi.registerCommand("telegram-disconnect", {
		description: "Stop the Telegram bridge in this pi session",
		handler: async (_args, ctx) => {
			await stopPolling();
			updateStatus(ctx);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		config = await readConfig();
		await mkdir(TEMP_DIR, { recursive: true });
		updateStatus(ctx);
	});

	// While a compaction runs ctx.isIdle() is false, so received messages wait in the queue (pi would refuse
	// them: "Cannot submit a prompt while compaction is in progress"). Hand them on once it is over.
	// The timer: pi emits session_compact before clearing its compaction state, in the same tick.
	const resumeAfterCompaction = (_event: unknown, ctx: ExtensionContext) => {
		setTimeout(() => {
			if (ctx.isIdle()) sendNextTurn(ctx);
		}, 0);
	};
	pi.on("session_compact", resumeAfterCompaction);
	pi.on("session_compact_failed", resumeAfterCompaction);
	pi.on("session_shutdown", async (_event, _ctx) => {
		queuedTelegramTurns = [];
		for (const state of mediaGroups.values()) {
			if (state.flushTimer) clearTimeout(state.flushTimer);
		}
		mediaGroups.clear();
		clearPreview();
		activeTelegramTurn = undefined;
		currentAbort = undefined;
		preserveQueuedTurnsAsHistory = false;
		await stopPolling();
	});

	// Constant whatever starts the turn, so the prompt cache holds; the origin travels in the message prefix.
	pi.on("before_agent_start", async (event) => {
		return {
			systemPrompt: event.systemPrompt + SYSTEM_PROMPT_SUFFIX,
		};
	});

	// A run is cut in parts by the messages pi hands the model (the one that starts it, and each one it
	// drains during it). Each part answers the paired chat in the mode its message calls for.
	function openPart(ctx: ExtensionContext, mode: PartMode, turn?: ActiveTelegramTurn): void {
		lastMode = mode;
		part = { answered: false };
		partText = undefined;
		if (mode === "silent") return;
		const target =
			turn ??
			(pollingPromise && config.allowedUserId !== undefined
				? { chatId: config.allowedUserId, queuedAttachments: [], content: [], historyText: "", messageIds: [] }
				: undefined);
		if (!target) return;
		activeTelegramTurn = { ...target, deferred: mode === "deferred" };
		if (mode === "deferred") return; // nothing shows until the answer is known
		previewState = { mode: draftSupport === "unsupported" ? "message" : "draft", pendingText: "", lastSentText: "" };
		startTypingLoop(ctx);
	}

	async function closePart(): Promise<void> {
		const turn = activeTelegramTurn;
		activeTelegramTurn = undefined;
		part = undefined;
		if (!turn) return;
		await stopTypingLoop();
		await sendFinalReply(turn, { text: partText });
		await finishMessages(turn.messageIds);
	}

	const sentTelegramTurn = (): ActiveTelegramTurn | undefined => (queuedTelegramTurns[0]?.sent ? queuedTelegramTurns.shift() : undefined);

	pi.on("agent_start", async (_event, ctx) => {
		currentAbort = () => ctx.abort();
		// Laurent's message handed on by the bridge: typing shows at once, he is waiting.
		const turn = activeTelegramTurn ? undefined : sentTelegramTurn();
		if (turn) openPart(ctx, "relay", turn);
		updateStatus(ctx);
	});

	pi.on("message_start", async (event, ctx) => {
		const role = (event.message as unknown as { role?: string }).role;
		if (role === "user" || role === "custom") {
			// The first message of a part decides its mode (a sub-agent wake is relayed); messages pi adds
			// before the model answers (other extensions' context) do not. pi drains follow-ups one at a time.
			if (part && !part.answered) return;
			const mode = role === "user" ? modeOf(getMessageText(event.message)) : "relay";
			if (part) await closePart();
			openPart(ctx, mode, mode === "relay" ? sentTelegramTurn() : undefined);
			return;
		}
		if (!isAssistantMessage(event.message)) return;
		if (!part) openPart(ctx, lastMode); // a run with no new message (a retry) goes on as the last one
		part!.answered = true;
		if (!activeTelegramTurn || activeTelegramTurn.deferred) return;
		if (previewState && (previewState.pendingText.trim().length > 0 || previewState.lastSentText.trim().length > 0)) {
			await finalizePreview(activeTelegramTurn.chatId);
		}
		previewState = { mode: draftSupport === "unsupported" ? "message" : "draft", pendingText: "", lastSentText: "" };
	});

	pi.on("message_update", async (event, _ctx) => {
		if (!activeTelegramTurn || activeTelegramTurn.deferred || !isAssistantMessage(event.message)) return;
		if (!previewState) {
			previewState = { mode: draftSupport === "unsupported" ? "message" : "draft", pendingText: "", lastSentText: "" };
		}
		previewState.pendingText = getMessageText(event.message);
		schedulePreviewFlush(activeTelegramTurn.chatId);
	});

	pi.on("message_end", async (event, _ctx) => {
		if (isAssistantMessage(event.message)) partText = getMessageText(event.message) || undefined;
	});

	// Spoken part as a voice note captioned with its text; the part after VOICE_MARKER follows as text, unread.
	async function sendVoiceReply(turn: ActiveTelegramTurn, text: string): Promise<void> {
		const markerAt = text.indexOf(VOICE_MARKER);
		const said = markerAt === -1 ? text : text.slice(0, markerAt);
		const toRead = markerAt === -1 ? "" : text.slice(markerAt + VOICE_MARKER.length).trim();
		const spoken = plainSpeech(said);
		if (spoken) {
			const captioned = spoken.length <= MAX_CAPTION_LENGTH;
			try {
				await mkdir(TEMP_DIR, { recursive: true });
				const voicePath = join(TEMP_DIR, `${Date.now()}-reply.ogg`);
				await synthesize(spoken, voicePath);
				await callTelegramMultipart<TelegramSentMessage>("sendVoice", { chat_id: String(turn.chatId), ...(captioned ? { caption: spoken } : {}) }, "voice", voicePath, "reply.ogg");
				if (!captioned) await sendTextReply(turn.chatId, turn.replyToMessageId, spoken);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				await sendTextReply(turn.chatId, turn.replyToMessageId, `⚠️ Synthèse vocale indisponible (${reason}) : réponse en texte.`);
				await sendTextReply(turn.chatId, turn.replyToMessageId, said.trim());
			}
		}
		if (toRead) await sendTextReply(turn.chatId, turn.replyToMessageId, toRead);
	}

	async function sendFinalReply(turn: ActiveTelegramTurn, assistant: ReturnType<typeof extractAssistantText>): Promise<void> {
		if (assistant.stopReason === "aborted") {
			clearPreview();
			return;
		}
		if (assistant.stopReason === "error") {
			clearPreview();
			await sendTextReply(turn.chatId, turn.replyToMessageId, assistant.errorMessage || "Telegram bridge: pi failed while processing the request.");
			return;
		}

		// A routine with nothing to say answers exactly SILENCE_MARK: only its files, if any, go out.
		if (turn.deferred && assistant.text?.trim() === SILENCE_MARK) {
			await sendQueuedAttachments(turn);
			return;
		}
		const finalText = assistant.text;
		if (previewState) {
			previewState.pendingText = finalText ?? previewState.pendingText;
		}

		if (finalText && config.replyMode === "voice") {
			clearPreview();
			await sendVoiceReply(turn, finalText);
		} else if (finalText && finalText.length <= MAX_MESSAGE_LENGTH) {
			// No preview to finalize (a deferred part): send the text itself.
			if (!(await finalizePreview(turn.chatId))) await sendTextReply(turn.chatId, turn.replyToMessageId, finalText);
		} else {
			clearPreview();
			if (finalText) {
				await sendTextReply(turn.chatId, turn.replyToMessageId, finalText);
			} else if (turn.queuedAttachments.length > 0) {
				await sendTextReply(turn.chatId, turn.replyToMessageId, "Attached requested file(s).");
			}
		}

		await sendQueuedAttachments(turn);
	}

	pi.on("agent_end", async (event, ctx) => {
		const turn = activeTelegramTurn;
		part = undefined;
		currentAbort = undefined;
		await stopTypingLoop();
		activeTelegramTurn = undefined;
		updateStatus(ctx);

		const assistant = extractAssistantText(event.messages);
		if (turn) await sendFinalReply(turn, assistant);
		// An aborted turn (pi stopping) stays in the journal and is replayed at the next start.
		if (turn && assistant.stopReason !== "aborted") await finishMessages(turn.messageIds);

		// Any turn hands the queue on, Telegram or not; an aborted one leaves it to the next message as history.
		if (assistant.stopReason !== "aborted" && !preserveQueuedTurnsAsHistory) sendNextTurn(ctx);
	});
}
