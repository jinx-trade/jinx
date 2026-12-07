import { describe, expect, it } from "vitest";
import { keywordMatcher, perHour, searchTweets, socialFields, socialQuery, tweetTone, xProviders, type Tweet } from "../src/signals/x.ts";
import { Http } from "../src/http.ts";
import { walletFields, walletTrades, type HeliusTx } from "../src/signals/wallet.ts";

const T = Date.parse("2026-10-17T12:00:00Z");
const tw = (minAgo: number, text = "gm", author = "a"): Tweet => ({ id: String(minAgo), text, at: T - minAgo * 60_000, author });

describe("X social", () => {
  it("post match: a new post that matches counts even when an older one scored higher", async () => {
    const now = Date.parse("2026-10-20T19:00:00Z");
    const tweets = [
      { id: "old", text: "Testing out the tech on $BONK", createdAt: new Date(now - 92 * 60_000).toISOString(), author: { userName: "someone" } },
      { id: "new", text: "again $BONK", createdAt: new Date(now - 2 * 60_000).toISOString(), author: { userName: "someone" } },
    ];
    const http = new Http({ retries: 0, fetch: async () => new Response(JSON.stringify({ tweets, has_next_page: false }), { status: 200 }) });
    const matcher = async (_c: string, _x: string | undefined, posts: Tweet[]) => posts.map((p) => ({ score: p.id === "old" ? 0.95 : 0.8, contradicts: false }));
    const [, postMatch] = xProviders(http, "k", { matcher });
    const sig = { id: "p", kind: "post_match", params: { accounts: ["someone"], claim: "posts about $BONK" } } as never;
    const snap = await postMatch!.fetch(sig, now);
    expect(snap?.fields).toMatchObject({ matched: true, match_score: 0.95, minutes_since_match: 2 });
  });

  it("an X data account out of credits reads as plain words on the run, not an HTTP error", async () => {
    const http = new Http({ retries: 0, fetch: async () => new Response(JSON.stringify({ error: "Unauthorized", message: "Credits is not enough.Please recharge" }), { status: 402 }) });
    await expect(searchTweets(http, "k", "from:someone", { ttlMs: 0 })).rejects.toThrow("Jinx can't read posts on X right now. This rule waits until it can.");
    // The provider passes it on (other errors read as no data), so the run shows it.
    const [, postMatch] = xProviders(http, "k");
    const sig = { id: "p", kind: "post_match", params: { accounts: ["someone"], claim: "posts about $BONK" } } as never;
    await expect(postMatch!.fetch(sig, Date.now())).rejects.toThrow("Jinx can't read posts on X right now");
  });

  it("builds one OR query for cashtags, keywords and accounts", () => {
    expect(socialQuery({ cashtags: ["PUMP"], keywords: [], accounts: [] })).toBe("$PUMP");
    expect(socialQuery({ cashtags: ["$WIF"], keywords: ["dog hat"], accounts: ["@ansem"] })).toBe("($WIF OR (dog hat) OR from:ansem)");
    // Several words: all of them, in any order; an exact phrase only when quoted.
    expect(socialQuery({ cashtags: [], keywords: ["ansem scammer", '"black jesus"'], accounts: [] })).toBe('((ansem scammer) OR "black jesus")');
  });

  it("counts a full window exactly and extrapolates a page that ran out", () => {
    expect(perHour({ tweets: [tw(50), tw(10)], full: true }, 3_600_000)).toBe(2);
    // 20 tweets over 10 minutes and more behind them: about 120 an hour.
    const busy = Array.from({ length: 20 }, (_, i) => tw(10 - i * (10 / 19)));
    expect(perHour({ tweets: busy.sort((a, b) => a.at - b.at), full: false }, 3_600_000)).toBe(120);
  });

  it("reads tone from crypto slang and compares with the hour before", () => {
    expect(tweetTone(["$PUMP to the moon 🚀", "this is a rug", "gm"])).toBe(0);
    expect(tweetTone(["LFG", "bullish af"])).toBe(1);
    const f = socialFields([tw(5, "bullish", "a"), tw(20, "lfg", "b"), tw(30, "gm", "a")], true, [tw(70)], true, T);
    expect(f).toEqual({ mentions_1h: 3, mentions_change_1h_pct: 200, unique_authors_1h: 2, sentiment: 1, mentions_5m: 1, mentions_15m: 1, minutes_since_mention: 5 });
    // Nothing in the hour: no newest post to count from.
    expect(socialFields([], true, [], true, T)).toMatchObject({ mentions_5m: 0, mentions_15m: 0, minutes_since_mention: null });
  });

  it("keyword fallback scores posts against a claim", async () => {
    const r = await keywordMatcher("Dogecoin payments on X", "no Dogecoin", [tw(1, "X will accept Dogecoin payments soon"), tw(2, "gm")]);
    expect(r[0]!.score).toBe(1);
    expect(r[1]!.score).toBe(0);
  });
});

describe("wallet tracking", () => {
  const W = "Wa11et1111111111111111111111111111111111111";
  const MINT = "Mint111111111111111111111111111111111111111";
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const txs: HeliusTx[] = [
    { signature: "a", timestamp: T / 1000 - 120, tokenTransfers: [{ mint: MINT, tokenAmount: 100, fromUserAccount: "pool", toUserAccount: W }], accountData: [{ account: W, nativeBalanceChange: -500_000_000 }] },
    { signature: "b", timestamp: T / 1000 - 1_800, tokenTransfers: [{ mint: MINT, tokenAmount: 40, fromUserAccount: W, toUserAccount: "pool" }, { mint: USDC, tokenAmount: 12, fromUserAccount: "pool", toUserAccount: W }], accountData: [{ account: W, nativeBalanceChange: 0 }] },
    { signature: "c", timestamp: T / 1000 - 7_200, tokenTransfers: [{ mint: "Other1111111111111111111111111111111111111", tokenAmount: 5, fromUserAccount: "pool", toUserAccount: W }], accountData: [{ account: W, nativeBalanceChange: -100_000_000 }] },
    { signature: "d", timestamp: T / 1000 - 60, transactionError: { x: 1 }, tokenTransfers: [{ mint: MINT, tokenAmount: 1, fromUserAccount: "pool", toUserAccount: W }] },
  ];

  it("turns parsed history into buys and sells, skipping failed transactions", () => {
    const trades = walletTrades(txs, W);
    expect(trades.map((t) => [t.side, t.sol])).toEqual([["buy", 0.5], ["sell", 0], ["buy", 0.1]]);
  });

  it("counts the last hour, for one token or all of them", () => {
    const trades = walletTrades(txs, W);
    expect(walletFields(trades, T, MINT, 60)).toEqual({ buys_1h: 1, sells_1h: 1, sol_spent_1h: 0.5, sol_received_1h: 0, minutes_since_buy: 2, minutes_since_sell: 30, token_balance: 60 });
    expect(walletFields(trades, T, undefined, null).minutes_since_buy).toBe(2);
    expect(walletFields(trades, T, "Nope111111111111111111111111111111111111111", 0)).toMatchObject({ buys_1h: 0, minutes_since_buy: null });
  });
});
