import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage, Part } from "@/components/legal/LegalPage";
import { brand } from "@/config/brand";

export const metadata: Metadata = { title: "Terms · Jinx" };

export default function Terms() {
  return (
    <LegalPage
      path="/terms"
      title="Terms of use"
      updated="7 December 2026"
      intro={
        <p>
          These terms cover your use of Jinx at {brand.domain}. Using the site or the app means you accept them. They’re written in plain
          language on purpose. If something is unclear, ask us before you trade.
        </p>
      }
    >
      <Part title="1. What Jinx is">
        <p>
          Jinx is an agent: software that trades for you. You describe a trade in your own words, Jinx turns it into rules, and, if you
          start a strategy, it places orders for you on third-party venues on Solana: Phoenix for perpetual futures and Jupiter for
          prediction markets. It trades nothing else.
        </p>
        <p>
          Jinx is not a broker, an exchange, a bank or an investment adviser. Nothing on the site is financial, legal or tax advice. The
          example strategies are examples, not recommendations.
        </p>
      </Part>

      <Part title="2. Your money stays yours">
        <p>
          Jinx never holds your funds. Your money sits in your own Solana wallet. The wallet Jinx creates for you is an embedded wallet
          run by Privy; it belongs to you and you can export its key.
        </p>
        <p>
          When you turn on trading you give Jinx a limited key. It can place and close trades for the strategies you start, but it can’t
          withdraw or send your money to anyone else. You can stop any strategy at any time, and you can move your money out whenever
          you like.
        </p>
      </Part>

      <Part title="3. Who can use it">
        <ul>
          <li>You must be at least 18 and allowed to enter into these terms where you live.</li>
          <li>
            You’re responsible for making sure trading these products is legal for you. The venues Jinx connects to have their own rules
            and restrict some countries. Don’t use Jinx to get around those restrictions.
          </li>
          <li>You can’t use Jinx if you’re on a sanctions list or acting for someone who is.</li>
        </ul>
      </Part>

      <Part title="4. You are in charge of your trades">
        <p>
          Every strategy runs the rules you approved, with the amount you chose. You decide when it starts and when it stops. Read the
          rules before you start: the AI that drafts them can misunderstand you, and a rule that reads right can still behave in a way you
          didn’t expect in a fast market.
        </p>
        <p>
          Past results don’t predict future ones. See <Link href="/risk">the risks</Link> for more.
        </p>
      </Part>

      <Part title="5. Fees">
        <ul>
          <li>Writing and testing strategies is free.</li>
          <li>Trades that a strategy places with real money pay Jinx a small fee per trade.</li>
          <li>Venues and networks charge their own fees on top, such as trading fees, funding and network fees.</li>
        </ul>
      </Part>

      <Part title="6. Things outside our control">
        <p>
          Jinx depends on other services: Solana, Phoenix, Jupiter, Privy, data providers and our hosting. They can go down, change,
          or fail to fill an order. Jinx can also have bugs or be offline. When that happens a strategy can miss a trade, trade late, or
          not close a position when its rule says it should. Stops and targets that Jinx watches wait while Jinx is down.
        </p>
        <p>
          Jinx is provided as it is, without guarantees. As far as the law allows, we aren’t liable for trading losses, missed trades,
          venue failures or indirect losses, and our total liability to you is limited to the fees you paid Jinx in the three months
          before the claim.
        </p>
      </Part>

      <Part title="7. Fair use">
        <p>
          Don’t try to break, overload or reverse-engineer the service, use it for market manipulation, or use someone else’s account.
          We can limit or close access for anyone who does, or where the law requires it. Your funds stay in your own wallet either way.
        </p>
      </Part>

      <Part title="8. Shared strategies">
        <p>
          Strategies you share are public without your name attached, and anyone can run them or build on them. Only share what you’re happy for others
          to use. Returns you choose to show on the leaderboard appear in percent only, never amounts or wallets.
        </p>
      </Part>

      <Part title="9. Changes">
        <p>
          We may update these terms as the product changes. The date at the top shows the latest version. If a change matters, we’ll
          say so on the site before it applies. Using Jinx after that means you accept the new terms.
        </p>
      </Part>
    </LegalPage>
  );
}
