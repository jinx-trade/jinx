"use client";
import { useState } from "react";
import { api, ApiError } from "@/lib/api";
import { useApi } from "@/lib/use-api";
import { Card, Btn, Pill } from "@/components/app/AppShell";

/**
 * Your own Solana RPC (optional). Jinx sends each of your trades through it as well as through its
 * own, so it can only help a trade land sooner; every safety check stays on Jinx's RPC.
 */
export function OwnRpc() {
  const q = useApi(() => api.myRpc(), []);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!q.data?.available) return null;
  const rpc = q.data.rpc;

  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.setMyRpc(url);
      setUrl("");
      await q.refresh();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "Couldn’t save it. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      await api.clearMyRpc();
      await q.refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="mt-6 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-[560px]">
          <div className="flex items-center gap-2">
            <h3 className="text-[15px] font-medium text-ink">Your own RPC</h3>
            <span className="text-[12.5px] text-faint">Optional</span>
          </div>
          <p className="mt-1 text-[13.5px] leading-relaxed text-muted">
            Add a Solana RPC you pay for (Helius, Triton, QuickNode, your own node). Jinx sends every trade through it as well as through its own, so trades land sooner when the
            network is busy. Every safety check stays on Jinx’s side, and if your RPC is slow or down, trades go out as before.
          </p>
        </div>
        {rpc && <Pill tone="long">Connected{rpc.latencyMs != null ? ` · ${rpc.latencyMs} ms` : ""}</Pill>}
      </div>
      {rpc ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-line px-4 py-3">
          <div className="min-w-0">
            <div className="truncate text-[14px] text-ink">{rpc.host}</div>
            <div className="text-[12.5px] text-faint">The key in your URL is stored encrypted and never shown again.</div>
          </div>
          <Btn variant="ghost" onClick={remove} disabled={busy}>
            Remove
          </Btn>
        </div>
      ) : (
        <form
          className="mt-4 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (url.trim()) void save();
          }}
        >
          <input
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://mainnet.helius-rpc.com/?api-key=…"
            autoComplete="off"
            spellCheck={false}
            className="h-9 min-w-0 flex-1 rounded-[10px] border border-line-2 bg-card px-3 text-[14px] text-ink outline-none placeholder:text-faint focus:border-ink/40"
          />
          <Btn type="submit" disabled={busy || !url.trim()}>
            {busy ? "Checking…" : "Connect"}
          </Btn>
        </form>
      )}
      {err && <p className="mt-2 text-[13px] text-short">{err}</p>}
    </Card>
  );
}
