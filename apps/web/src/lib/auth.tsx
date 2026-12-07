"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import { PrivyProvider, usePrivy } from "@privy-io/react-auth";
import { toSolanaWalletConnectors } from "@privy-io/react-auth/solana";
import { api, authLoaded, authLoading, setTokenGetter } from "./api";

/**
 * Sign-in for the app. With NEXT_PUBLIC_PRIVY_APP_ID set, users sign in with
 * Privy (external EVM/Solana wallet, email or Google; embedded wallets are
 * created for users without one). Without it the app runs in local mode: a
 * single implicit user, which matches the API's local mode.
 */

const APP_ID = process.env.NEXT_PUBLIC_PRIVY_APP_ID?.trim() || "";
const CLIENT_ID = process.env.NEXT_PUBLIC_PRIVY_CLIENT_ID?.trim() || undefined;

export interface AuthState {
  enabled: boolean;
  ready: boolean;
  authenticated: boolean;
  /** Short label for the signed-in user: wallet address or email. */
  label: string | null;
  wallets: { address: string; chain: "ethereum" | "solana" | "other"; embedded: boolean }[];
  login: () => void;
  logout: () => Promise<void>;
}

const LOCAL: AuthState = {
  enabled: false,
  ready: true,
  authenticated: true,
  label: "Local mode",
  wallets: [],
  login: () => {},
  logout: async () => {},
};

/**
 * Demo builds for product videos: a signed-in user against a mock API.
 * Set NEXT_PUBLIC_DEMO_USER to the label to show. Never set in a public build.
 */
const DEMO_USER = process.env.NEXT_PUBLIC_DEMO_USER?.trim() || "";
const DEMO: AuthState = { ...LOCAL, enabled: true, label: DEMO_USER };
/** A demo build: signed in, but without Privy (its hooks aren't available). */
export const IS_DEMO = Boolean(DEMO_USER);

/**
 * A public practice demo (NEXT_PUBLIC_GUESTS=1, no Privy app id): no sign-in and no wallets. Each
 * browser keeps a random guest id and sends it as its token, so its runs and practice money are its
 * own. Needs an API started with JINX_GUESTS=1.
 */
export const IS_GUEST = !APP_ID && process.env.NEXT_PUBLIC_GUESTS === "1";
const GUEST: AuthState = { ...LOCAL, label: "Guest" };
const GUEST_KEY = "jinx:guest";
function guestToken(): string {
  try {
    const had = localStorage.getItem(GUEST_KEY);
    if (had && /^guest_[A-Za-z0-9]{16,64}$/.test(had)) return had;
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const made = `guest_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    localStorage.setItem(GUEST_KEY, made);
    return made;
  } catch {
    // No storage (private mode): one id for this page load.
    return (sessionGuest ??= `guest_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")}`);
  }
}
let sessionGuest: string | undefined;
// Set before any page renders, so the first request already carries the guest id.
if (IS_GUEST && typeof window !== "undefined") setTokenGetter(async () => guestToken());

const AuthContext = createContext<AuthState>(LOCAL);

export const useAuth = () => useContext(AuthContext);

/**
 * For actions that need an account: returns `true` when the user may proceed,
 * otherwise opens the sign-in modal and returns `false`.
 */
export function useRequireAuth() {
  const auth = useAuth();
  return useCallback(() => {
    if (!auth.enabled || auth.authenticated) return true;
    auth.login();
    return false;
  }, [auth]);
}

export const shortAddress = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

function PrivyBridge({ children }: { children: ReactNode }) {
  const { ready, authenticated, user, login, logout, getAccessToken } = usePrivy();
  const reported = useRef<string | null>(null);

  // Every API request carries the Privy access token while signed in. Set during render, not in an
  // effect: child effects run before this component's, and a page's first request must already
  // carry the token (otherwise it fails with "sign in required" until the next poll).
  setTokenGetter(authenticated ? () => getAccessToken() : null);
  if (ready) authLoaded();
  else authLoading();
  useEffect(() => () => setTokenGetter(null), []);

  const wallets = useMemo<AuthState["wallets"]>(() => {
    const out: AuthState["wallets"] = [];
    for (const a of user?.linkedAccounts ?? []) {
      if (a.type !== "wallet") continue;
      const w = a as unknown as { address: string; chainType?: string; walletClientType?: string };
      out.push({
        address: w.address,
        chain: w.chainType === "ethereum" ? "ethereum" : w.chainType === "solana" ? "solana" : "other",
        embedded: w.walletClientType === "privy",
      });
    }
    return out;
  }, [user]);

  // Tell the API which wallets the user has (for display; the API authorizes by token only).
  useEffect(() => {
    if (!authenticated || !user) return;
    const key = `${user.id}:${wallets.map((w) => w.address).join(",")}`;
    if (reported.current === key) return;
    reported.current = key;
    api.reportProfile({ wallets: wallets.map((w) => w.address), displayName: user.email?.address ?? null }).catch(() => {});
  }, [authenticated, user, wallets]);

  const value = useMemo<AuthState>(
    () => ({
      enabled: true,
      ready,
      authenticated,
      label: user ? (wallets[0] ? shortAddress(wallets[0].address) : user.email?.address ?? "Signed in") : null,
      wallets,
      login,
      logout,
    }),
    [ready, authenticated, user, wallets, login, logout]
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  // A closed public build (no API yet) never loads the wallet SDK.
  if (!APP_ID || process.env.NEXT_PUBLIC_APP_CLOSED) return <AuthContext.Provider value={IS_GUEST ? GUEST : LOCAL}>{children}</AuthContext.Provider>;
  if (DEMO_USER) return <AuthContext.Provider value={DEMO}>{children}</AuthContext.Provider>;
  const dark = typeof document !== "undefined" && document.documentElement.dataset.theme === "dark";
  return (
    <PrivyProvider
      appId={APP_ID}
      clientId={CLIENT_ID}
      config={{
        // Email first for anyone without a wallet, X for traders who live there, then wallets.
        loginMethods: ["email", "twitter", "wallet"],
        appearance: {
          theme: dark ? "dark" : "light",
          accentColor: dark ? "#F4F2ED" : "#171613",
          landingHeader: "Sign in to Jinx",
          loginMessage: "Your funds stay in your wallet. Nothing trades without your approval.",
          showWalletLoginFirst: false,
          walletChainType: "ethereum-and-solana",
        },
        embeddedWallets: {
          ethereum: { createOnLogin: "users-without-wallets" },
          solana: { createOnLogin: "users-without-wallets" },
        },
        externalWallets: { solana: { connectors: toSolanaWalletConnectors() } },
      }}
    >
      <PrivyBridge>{children}</PrivyBridge>
    </PrivyProvider>
  );
}
