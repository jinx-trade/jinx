import { randomBytes } from "node:crypto";
import type { Accounts } from "./accounts.ts";

/**
 * Per-user Telegram alerts through one Jinx bot.
 *
 * Linking: the app asks for a one-time code and opens t.me/<bot>?start=<code>.
 * Telegram sends "/start <code>" to the bot; we match the code to the user and
 * remember the chat. "/stop" in the chat unlinks it. Updates arrive by long
 * polling, so no public webhook URL is needed.
 */

type Fetch = typeof fetch;

interface Update {
  update_id: number;
  message?: { chat: { id: number; type: string }; from?: { username?: string }; text?: string };
  /** A tap on one of a message's buttons (Buy / Skip on a buy that waits for the owner). */
  callback_query?: { id: string; data?: string; message?: { message_id: number; chat: { id: number }; text?: string } };
}

/** Answers a buy waiting for the owner; resolves false when it's no longer waiting. */
export type Decide = (deploymentId: string, key: string, approve: boolean) => Promise<boolean>;

const CODE_TTL_MS = 15 * 60_000;

export class TelegramBot {
  private readonly token: string;
  private readonly accounts: Accounts;
  private readonly fetchImpl: Fetch;
  private username: string | null;
  private offset = 0;
  private running = false;
  private log: (m: string) => void;
  /** Set by the server: how a Buy / Skip tap reaches the engine. */
  decide: Decide | null = null;

  constructor(token: string, accounts: Accounts, opts: { username?: string; fetch?: Fetch; log?: (m: string) => void } = {}) {
    this.token = token;
    this.accounts = accounts;
    this.fetchImpl = opts.fetch ?? fetch;
    this.username = opts.username?.replace(/^@/, "") || null;
    this.log = opts.log ?? (() => {});
  }

  private async call<T>(method: string, body: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    const res = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    const json = (await res.json()) as { ok: boolean; result: T; description?: string };
    if (!json.ok) throw new Error(`telegram ${method}: ${json.description ?? res.status}`);
    return json.result;
  }

  async botUsername(): Promise<string> {
    if (!this.username) this.username = (await this.call<{ username: string }>("getMe")).username;
    return this.username;
  }

  /** A t.me deep link that links the chat it is opened in to this user. */
  async linkUrl(userId: string): Promise<string> {
    const code = randomBytes(12).toString("base64url");
    this.accounts.createTelegramCode(userId, code, CODE_TTL_MS);
    return `https://t.me/${await this.botUsername()}?start=${code}`;
  }

  async sendTo(chatId: string, text: string, link?: { text: string; url: string }): Promise<void> {
    await this.call("sendMessage", {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      ...(link ? { reply_markup: { inline_keyboard: [[{ text: link.text, url: link.url }]] } } : {}),
    });
  }

  /** Sends to the user's linked chat, if any (with a button that opens a page). Returns whether a chat was linked. */
  async sendToUser(userId: string, text: string, link?: { text: string; url: string }): Promise<boolean> {
    const link_ = this.accounts.telegramLink(userId);
    if (!link_) return false;
    const chat = link_;
    try {
      await this.sendTo(chat.chatId, text, link);
    } catch (e) {
      // The user blocked the bot or deleted the chat: forget it.
      if (/blocked|chat not found|deactivated/i.test((e as Error).message)) this.accounts.removeTelegramChat(chat.chatId);
      throw e;
    }
    return true;
  }

  /**
   * A buy that waits for the owner's yes: a message with Buy / Skip buttons. The button carries a
   * short token (Telegram allows 64 bytes), kept with the run and the buy it answers.
   */
  async sendApproval(userId: string, o: { deploymentId: string; key: string; title: string; text: string; minutes: number }): Promise<boolean> {
    const link = this.accounts.telegramLink(userId);
    if (!link) return false;
    const token = randomBytes(9).toString("base64url");
    this.accounts.kvSet(`tg_ask:${token}`, JSON.stringify({ userId, deploymentId: o.deploymentId, key: o.key }));
    await this.call("sendMessage", {
      chat_id: link.chatId,
      text: `◆ ${o.title}\nWaiting for your OK: ${o.text}\nSkipped by itself in ${o.minutes} min if you don't answer.`,
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [[{ text: "Buy", callback_data: `a:${token}:y` }, { text: "Skip", callback_data: `a:${token}:n` }]] },
    });
    return true;
  }

  private async answer(q: NonNullable<Update["callback_query"]>): Promise<void> {
    const [kind, token, yn] = (q.data ?? "").split(":");
    const chatId = q.message ? String(q.message.chat.id) : null;
    const done = async (toast: string, line?: string) => {
      await this.call("answerCallbackQuery", { callback_query_id: q.id, text: toast }).catch(() => {});
      if (q.message && chatId) await this.call("editMessageText", { chat_id: chatId, message_id: q.message.message_id, text: `${q.message.text ?? ""}\n\n${line ?? toast}` }).catch(() => {});
    };
    if (kind !== "a" || !token) return void (await done("Unknown button"));
    let ask: { userId: string; deploymentId: string; key: string } | null = null;
    try {
      ask = JSON.parse(this.accounts.kvGet(`tg_ask:${token}`) ?? "null");
    } catch {}
    // Only the chat linked to the run's owner may answer.
    if (!ask || !chatId || this.accounts.telegramLink(ask.userId)?.chatId !== chatId) return void (await done("This is no longer waiting"));
    const yes = yn === "y";
    const ok = this.decide ? await this.decide(ask.deploymentId, ask.key, yes).catch(() => false) : false;
    await done(ok ? (yes ? "Buying now" : "Skipped") : "This is no longer waiting", ok ? (yes ? "→ You said yes. Buying now." : "→ Skipped.") : "→ No longer waiting.");
  }

  /** Handles one batch of updates (exposed for tests). */
  async handle(updates: Update[]): Promise<void> {
    for (const u of updates) {
      this.offset = Math.max(this.offset, u.update_id + 1);
      if (u.callback_query) {
        await this.answer(u.callback_query).catch((e) => this.log(`telegram button: ${(e as Error).message}`));
        continue;
      }
      const m = u.message;
      if (!m?.text || m.chat.type !== "private") continue;
      const chatId = String(m.chat.id);
      const [cmd, arg] = m.text.trim().split(/\s+/, 2);
      if (cmd === "/start" && arg) {
        const userId = this.accounts.consumeTelegramCode(arg);
        if (userId) {
          this.accounts.setTelegramLink(userId, chatId, m.from?.username ?? null);
          await this.sendTo(chatId, "Connected. Alerts from your Jinx runs will arrive here. Send /stop to turn them off.").catch(() => {});
        } else {
          await this.sendTo(chatId, "That link has expired. Open Settings in Jinx and connect Telegram again.").catch(() => {});
        }
      } else if (cmd === "/stop") {
        this.accounts.removeTelegramChat(chatId);
        await this.sendTo(chatId, "Alerts are off. Connect again from Settings in Jinx any time.").catch(() => {});
      } else if (cmd === "/start") {
        await this.sendTo(chatId, "Hi. Connect this chat from Settings in Jinx to get alerts from your runs.").catch(() => {});
      }
    }
  }

  /** Long-polls getUpdates until stop() is called. */
  start(): void {
    if (this.running) return;
    this.running = true;
    void (async () => {
      while (this.running) {
        try {
          const updates = await this.call<Update[]>("getUpdates", { offset: this.offset, timeout: 25, allowed_updates: ["message", "callback_query"] });
          await this.handle(updates);
        } catch (e) {
          this.log(`telegram polling: ${(e as Error).message}`);
          await new Promise((r) => setTimeout(r, 5_000));
        }
      }
    })();
  }

  stop(): void {
    this.running = false;
  }
}
