# pi-telegram

![pi-telegram screenshot](screenshot.png)

> Full pi build session: [View the session transcript](https://pi.dev/session/#14acfe07b7844c8abec55ed9fbddc17f), which captures the full pi session in which `pi-telegram` was built.

Telegram DM bridge for pi.

## Install

From git:

```bash
pi install git:github.com/badlogic/pi-telegram
```

Or for a single run:

```bash
pi -e git:github.com/badlogic/pi-telegram
```

## Configure

### Telegram

1. Open [@BotFather](https://t.me/BotFather)
2. Run `/newbot`
3. Pick a name and username
4. Copy the bot token

### pi

Start pi, then run:

```bash
/telegram-setup
```

Paste the bot token when prompted.

The extension stores config in:

```text
~/.pi/agent/telegram.json
```

## Connect a pi session

The Telegram bridge is session-local. Connect it only in the pi session that should own the bot:

```bash
/telegram-connect
```

To stop polling in the current session:

```bash
/telegram-disconnect
```

Check status:

```bash
/telegram-status
```

## Pair your Telegram account

After token setup and `/telegram-connect`:

1. Open the DM with your bot in Telegram
2. Send `/start`

The first DM user becomes the allowed Telegram user for the bridge. The extension only accepts messages from that user.

## Usage

Chat with your bot in Telegram DMs.

### Send text

Send any message in the bot DM. It is forwarded into pi with a `[telegram]` prefix.

### Send images and files

Send images, albums, or files in the DM.

The extension:
- downloads them to `~/.pi/agent/tmp/telegram`
- includes local file paths in the prompt
- forwards inbound images as image inputs to pi

### Send voice notes

Voice and audio messages are transcribed by a `telegram-transcribe` command found on `PATH` (it takes the audio file path and prints the text). The transcript is sent back in reply to the note before pi sees it. If transcription fails, the bot says so and no turn starts.

### Voice replies

`/voix` switches replies to voice notes, `/texte` back to text (the default). The mode is saved in `telegram.json`.

In voice mode, each Telegram message tells pi its reply will be read aloud, and that what should be read rather than heard (links, code, long lists) goes after a line `[à lire]`. The part before the marker is synthesized by a `telegram-synthesize` command found on `PATH` (text on stdin, output path as its only argument, OGG/Opus out, non-zero exit with the reason as the last stderr line) and sent as a voice note captioned with its text; over Telegram's 1024-character caption limit the text follows as a message instead. The part after the marker and any `telegram_attach` files follow as messages. If synthesis is missing or fails, the reply is sent as text with a warning.

### Ask for files back

If you ask pi for a file or generated artifact, pi should call the `telegram_attach` tool. The extension then sends those files with the next Telegram reply.

Examples:
- `summarize this image`
- `read this README and summarize it`
- `write me a markdown file with the plan and send it back`
- `generate a shell script and attach it`

### Stop a run

In Telegram, send:

```text
stop
```

or:

```text
/stop
```

That aborts the active pi turn.

### Queue follow-ups

If you send more Telegram messages while pi is busy, they are queued and processed in order, also when pi is busy with a turn that did not come from Telegram.

### Nothing lost on a restart

Each received message is written to `~/.pi/agent/telegram-pending.json` before it is confirmed to Telegram, and removed once its turn has ended (or once handled, for commands). Messages still there at the next `/telegram-connect` (queued, or whose turn was interrupted by the stop) are handled again, in order, before new ones. A turn Laurent stops with `stop` is not replayed.

### Turns that did not come from Telegram

While the bridge is connected and paired, the final reply of any other turn (a sub-agent waking pi up with its result, a prompt typed in the terminal) is also sent to the paired chat, and `telegram_attach` works there too.

A turn whose prompt starts with `[relève]` (the nightly handover) sends nothing: no reply, preview or typing. If pi drains such a prompt into a running turn, what came before it answers that turn and the rest stays silent.

A turn whose prompt starts with `[routine]` is deferred: no typing or preview while it runs, then its answer goes out in the current voice or text mode, with its files. An answer that is exactly `[rien à dire]` (blanks aside) sends nothing but its files.

The mode is decided by each message pi hands the model, not only the first: when pi drains a message into a running turn, the part before it is answered, and the part after it follows that message's mode (`[relève]` silent, `[routine]` deferred, anything else relayed).

## Streaming

The extension streams assistant text previews back to Telegram while pi is generating.

It tries Telegram draft streaming first with `sendMessageDraft`. If that is not supported for your bot, it falls back to `sendMessage` plus `editMessageText`.

## Notes

- Only one pi session should be connected to the bot at a time
- Replies are sent as normal Telegram messages, not quote-replies
- Long replies are split below Telegram's 4096 character limit
- Outbound files are sent via `telegram_attach`

## Development

```bash
npm install
npm test           # bridge tests: fake pi extension API, fake Telegram Bot API
npm run typecheck
```

## License

MIT
