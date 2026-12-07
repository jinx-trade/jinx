import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts } from "../src/lib/accounts.ts";
import { TelegramBot } from "../src/lib/telegram.ts";
import { createNotifier } from "../src/lib/alerts.ts";
import type { EngineEvent } from "@jinx/engine";

function setup() {
  const accounts = new Accounts(join(mkdtempSync(join(tmpdir(), "jinx-tg-")), "a.db"));
  const sent: { chat_id: string; text: string }[] = [];
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (url: string, init: { body: string }) => {
    const method = url.split("/").pop();
    const body = JSON.parse(init.body);
    calls.push({ method: method!, body });
    if (method === "sendMessage") sent.push(body);
    const result = method === "getMe" ? { username: "jinx_alerts_bot" } : true;
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }) as never;
  const bot = new TelegramBot("123:abc", accounts, { fetch: fetchImpl });
  return { accounts, bot, sent, calls };
}
const msg = (id: number, chat: number, text: string) => ({ update_id: id, message: { chat: { id: chat, type: "private" }, from: { username: "leo" }, text } });

describe("per-user Telegram alerts", () => {
  it("links a chat with a one-time code from the deep link", async () => {
    const { accounts, bot, sent } = setup();
    const url = await bot.linkUrl("did:privy:u1");
    expect(url).toMatch(/^https:\/\/t\.me\/jinx_alerts_bot\?start=[\w-]{16}$/);
    const code = url.split("start=")[1]!;
    await bot.handle([msg(1, 555, `/start ${code}`)]);
    expect(accounts.telegramLink("did:privy:u1")).toMatchObject({ chatId: "555", username: "leo" });
    expect(sent.at(-1)!.text).toMatch(/^Connected/);
    // codes are single use
    await bot.handle([msg(2, 777, `/start ${code}`)]);
    expect(sent.at(-1)!.text).toMatch(/expired/);
    expect(accounts.telegramLink("did:privy:u1")!.chatId).toBe("555");
  });

  it("/stop unlinks, and alerts go only to the run owner's chat", async () => {
    const { accounts, bot, sent } = setup();
    accounts.setTelegramLink("u1", "555", null);
    accounts.setDeploymentOwner("dep1", "u1");
    let listener: (e: EngineEvent) => void = () => {};
    const notifier = createNotifier({ subscribe: (l) => ((listener = l), () => {}) }, [], {
      strategyName: async () => "BTC momentum",
      perUser: { ownerOf: (id) => accounts.deploymentOwner(id), send: (u, a) => bot.sendToUser(u, `◆ ${a.strategyName}\n${a.text}`) },
    });
    listener({ id: "e1", deploymentId: "dep1", ts: 1, type: "notify", message: "BTC entry conditions met", data: { actionId: "a1", channel: "telegram" } });
    listener({ id: "e2", deploymentId: "dep-other", ts: 1, type: "notify", message: "not yours", data: { actionId: "a1" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual([{ chat_id: "555", text: "◆ BTC momentum\nBTC entry conditions met", disable_web_page_preview: true }]);
    await bot.handle([msg(3, 555, "/stop")]);
    expect(accounts.telegramLink("u1")).toBeNull();
    notifier.unsubscribe();
  });
});

describe("buys that wait for the owner's yes", () => {
  it("sends Buy / Skip buttons; only the owner's chat can answer; the message says what happened", async () => {
    const { accounts, bot, calls } = setup();
    accounts.setTelegramLink("did:privy:u1", "555", "leo");
    const answers: [string, string, boolean][] = [];
    bot.decide = async (d, k, yes) => (answers.push([d, k, yes]), true);
    expect(await bot.sendApproval("did:privy:u1", { deploymentId: "dep1", key: "s:g:listing:MINT", title: "Graduates", text: "Buy $WIF with $20", minutes: 5 })).toBe(true);
    const msg = calls.find((c) => c.method === "sendMessage")!.body as { text: string; reply_markup: { inline_keyboard: { text: string; callback_data: string }[][] } };
    expect(msg.text).toMatch(/Waiting for your OK: Buy \$WIF with \$20/);
    const [buy, skip] = msg.reply_markup.inline_keyboard[0]!;
    expect([buy!.text, skip!.text]).toEqual(["Buy", "Skip"]);
    expect(buy!.callback_data.length).toBeLessThanOrEqual(64);
    // Someone else's chat can't answer.
    await bot.handle([{ update_id: 10, callback_query: { id: "q1", data: buy!.callback_data, message: { message_id: 7, chat: { id: 999 }, text: msg.text } } }]);
    expect(answers).toEqual([]);
    // The owner taps Buy.
    await bot.handle([{ update_id: 11, callback_query: { id: "q2", data: buy!.callback_data, message: { message_id: 7, chat: { id: 555 }, text: msg.text } } }]);
    expect(answers).toEqual([["dep1", "s:g:listing:MINT", true]]);
    expect((calls.filter((c) => c.method === "editMessageText").at(-1)!.body as { text: string }).text).toMatch(/Buying now/);
    // No linked chat: nothing to send.
    expect(await bot.sendApproval("did:privy:nobody", { deploymentId: "dep1", key: "k", title: "t", text: "x", minutes: 5 })).toBe(false);
  });
});
