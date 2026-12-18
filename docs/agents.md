# For AI agents

x402-rebooker is built for the polling case: an agent holding a user's itinerary checks it for a cent, and acts only when the answer changes. Discovery, payment, and verification all happen over plain HTTP with no accounts.

**Pay in USDC on Base or Solana — your client picks the rail.** Every 402 challenge carries both requirements at the same price; send `PAYMENT-SIGNATURE` for whichever wallet you hold.

## Discovery

Two machine-readable entry points, served by every deployment:

1. **`/skill.md`** (also at the repo root) — a human-and-agent-readable skill file describing every endpoint, price, parameter, and response schema, following the agentres.dev skill.md pattern. Feed it to your agent as context and it knows how to use the service.
2. **`GET /.well-known/x402`** — a JSON manifest (`x402Version`, `payment.rails[]`, and `resources[]` with prices, both networks, per-rail `accepts`, and output schemas) in the discovery format indexed by [x402scan.com](https://x402scan.com), the x402 Bazaar, and [agentic.market](https://agentic.market).

Also call **`GET /sources`** (free) to learn whether a given deployment can reach live inventory, before you spend anything.

**Operators:** after deploying, submit your base URL to those indexes so agents can find you — x402scan crawls `/.well-known/x402` automatically once listed.

### Protocol version

This service speaks **x402 v2**: the 402 carries `{ x402Version: 2, error, resource, accepts[], extensions }`
base64-encoded in the `PAYMENT-REQUIRED` header and repeated as the JSON body. Networks are CAIP-2 ids
(`eip155:84532`, `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`), prices are in `amount` (USDC atomic
units), and the route's input and output schema travel in `extensions.bazaar`, so you can build a
valid request and know the response shape before you spend anything.

v1 clients (`x402-fetch` 1.x) send an `X-PAYMENT` header; this server answers it with a 402 asking
for `PAYMENT-SIGNATURE`. Use a v2 client such as `@x402/fetch`.

## Paying

Any x402 v2 client works. With the official `@x402/fetch`:

```ts
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client().register(
  "eip155:*",
  new ExactEvmScheme(privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`)),
);
// Refuse to sign anything above 0.10 USDC, whatever a server asks for.
client.onBeforePaymentCreation(async ({ selectedRequirements }) =>
  BigInt(selectedRequirements.amount) > 100_000n ? { abort: true, reason: "over cap" } : undefined,
);
const payFetch = wrapFetchWithPayment(fetch, client);
const res = await payFetch("https://rebooker.example/scan", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    domain: "flight",
    current: { origin: "JFK", destination: "LAX", departureDate: "2026-09-14", pricePaidUsd: 412, stops: 1, carrier: "AA" },
    cancellationFeeUsd: 75,
    minSavingsUsd: 25,
  }),
});
const { report } = await res.json();
if (report.payload.verdict === "rebook") { /* act */ }
```

The wrapper handles the 402 → sign → retry loop and picks the `accepts[]` entry it has a signer for (here the EVM one). It has no spending cap of its own, so the `onBeforePaymentCreation` hook above caps each payment at 0.10 USDC before anything is signed and a misconfigured server can't drain the wallet. You pay only for scans that succeed: the server settles after the scan answers below 400, so a malformed body (400) is not charged.

### Solana rail

Register the official SVM scheme for `solana:*` on the same client. It builds an SPL `transferChecked` for `amount` to the base58 `payTo`, with the facilitator's `extra.feePayer` as the fee payer, so a USDC balance is sufficient — no SOL required.

```ts
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { base58 } from "@scure/base";

const signer = await createKeyPairSignerFromBytes(base58.decode(process.env.SOLANA_PRIVATE_KEY!));
client.register("solana:*", new ExactSvmScheme(signer));
```

### Reading the settlement receipt

Every paid `200` carries `PAYMENT-RESPONSE`, a base64 x402 v2 `SettleResponse`: `{success, transaction, network, payer}` (decode it with `decodePaymentResponseHeader` from `@x402/core/http`). The body's `payment` field is the server's view of the same payment, `{success, rail, network, facilitator, transaction, payer, amount, asset}`; its `transaction` is `null` because the payment settles after the report is built. Use `rail` or `network` to record which chain your budget was drawn on.

## What you get back

A signed report. The three fields an agent should branch on:

| Field | Use it for |
|---|---|
| `verdict` | `rebook` or `hold`. The entire decision, already made against *your* threshold |
| `savings.netUsd` | The gain after the cancellation fee you declared. Never present a gross saving to a user |
| `live` | `false` means fixtures. **Never act on a fixture report** — surface it as a dry run |

Then, before acting, read `best.tradeoffs`. A cheaper fare with a different carrier, one seat left, or a non-refundable rate is not automatically better, and the report names those costs rather than burying them.

`rebookSteps` is ordered for execution: book the replacement, verify the fine print, cancel the old booking, keep the report. An agent that follows that order cannot strand its user with nothing booked.

Because a failing live lookup degrades to labeled fixtures instead of erroring, a paid call always returns a usable report — payment never disappears into a side effect.

## Polling pattern

This service is priced per scan precisely so that watching is cheap:

```ts
// Once a day until the trip, ~$0.01 a look.
const report = await scanBooking(itinerary);
if (report.payload.verdict === "rebook" && report.payload.live) {
  await notifyUser(report.payload.reason, report.payload.rebookSteps);
}
```

Set `minSavingsUsd` to the smallest gain your user actually cares about — it moves the decision into the report instead of into your prompt. Set `cancellationFeeUsd` honestly; it is the difference between a real recommendation and a expensive mistake.

For hard budget ceilings across many polls, wrap your fetch with [`x402-agent-wallet`](https://github.com/nirholas/x402-agent-wallet)'s policy checks.

## MCP integration

To give Claude this capability as a tool, see [`examples/mcp-tool.md`](https://github.com/nirholas/x402-rebooker/blob/main/examples/mcp-tool.md) — a minimal MCP server exposing `scan_booking` and `rebooker_sources`, paying its own way via `x402-fetch`.

## Composing with the suite

- `x402-flight-search` finds the original booking; `x402-rebooker` watches it afterwards.
- `x402-confirmations` normalizes booking confirmations into the `current` object this service expects.
- `x402-concierge` can run a scan as one step of a larger plan and hand you the report inline with its own receipt.
- `x402-price-watch` is the sibling for pure price polling with cursors and deltas; the rebooker is the one that turns a price move into an ordered set of actions.

Questions or integration help: **nichxbt@gmail.com**
