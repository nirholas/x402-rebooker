# curl walkthrough — raw 402 → pay → 200

Start the server:

```bash
npm run dev        # boots with the suite's default receive addresses
```

Every paid route is **dual rail**: the 402 lists USDC on Base *and* USDC on Solana at the same price, and you pay with whichever wallet you have.

## 0. Will this scan be live? (free)

```bash
curl -s http://localhost:4043/sources | jq
```

```json
{
  "flight":   { "provider": "Amadeus Self-Service — /v2/shopping/flight-offers", "live": false,
                "unlock": "AMADEUS_CLIENT_ID + AMADEUS_CLIENT_SECRET (free at developers.amadeus.com)" },
  "campsite": { "provider": "RIDB — /facilities", "live": false,
                "unlock": "RIDB_API_KEY (free at ridb.recreation.gov/profile)" }
}
```

`live: false` means the scan will return deterministic fixtures. Useful for wiring up a client; never act on one.

## 1. Hit the paid route without payment → 402

```bash
curl -si -X POST http://localhost:4043/scan \
  -H 'content-type: application/json' \
  -d '{
    "domain": "flight",
    "current": { "origin":"JFK","destination":"LAX","departureDate":"2026-09-14","pricePaidUsd":412,"stops":1,"carrier":"AA","bookingRef":"ABC123" },
    "cancellationFeeUsd": 75,
    "minSavingsUsd": 25
  }'
```

Response (trimmed):

```
HTTP/1.1 402 Payment Required
PAYMENT-REQUIRED: eyJ4NDAyVmVyc2lvbiI6Mi…   (base64 of the body below)
Content-Type: application/json

{
  "x402Version": 2,
  "error": "PAYMENT-SIGNATURE header is required",
  "resource": {
    "url": "http://localhost:4043/scan",
    "description": "Scan live inventory against a booking you already hold; returns a signed better-option report with candidates, net savings and rebook steps",
    "mimeType": "application/json",
    "serviceName": "x402-rebooker"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "eip155:84532",
      "amount": "10000",
      "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "payTo": "0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
      "maxTimeoutSeconds": 60,
      "extra": { "name": "USDC", "version": "2" }
    },
    {
      "scheme": "exact",
      "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
      "amount": "10000",
      "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      "payTo": "WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW",
      "maxTimeoutSeconds": 60,
      "extra": { "feePayer": "<the facilitator's fee payer>" }
    }
  ],
  "extensions": { "bazaar": { "info": { "input": { … }, "output": { … } }, "schema": { … } } }
}
```

This is x402 v2: networks are CAIP-2 ids (`eip155:84532` is Base Sepolia, `solana:EtWTRABZ…` is Solana Devnet), and `extensions.bazaar` describes the request and the 200 body.

The `accepts` array is the machine-readable price sheet, one entry per rail: `amount` is in USDC atomic units (6 decimals), `asset` is the USDC contract/mint on the named network. Pick one:

```bash
curl -s -X POST http://localhost:4043/scan -H 'content-type: application/json' \
  -d '{"domain":"flight","current":{"origin":"JFK","destination":"LAX","departureDate":"2026-09-14","pricePaidUsd":412}}' \
  | jq '.accepts[] | {network, payTo, asset, amount}'
```

## 2. Pay — on either rail

The `PAYMENT-SIGNATURE` header is a base64-encoded, wallet-signed authorization matching one of those entries. Hand-rolling it means EIP-712 (Base) or SPL transaction building (Solana) — use a client:

**Base / EVM**

```bash
PRIVATE_KEY=0x... npm run client       # examples/agent-client.ts does the full flow
```

Under the hood: parse the 402 → sign an EIP-3009 `transferWithAuthorization` for the exact amount → retry with `PAYMENT-SIGNATURE: <base64 payload>`.

**Solana**

Use any x402 v2 Solana client, for example `@x402/fetch` with `ExactSvmScheme` from `@x402/svm/exact/client`. Under the hood: build an SPL `transferChecked` for `amount` to the base58 `payTo` with `extra.feePayer` as the fee payer, have the wallet sign it, base64-encode the x402 v2 payload, retry with `PAYMENT-SIGNATURE`. The facilitator's fee payer covers the SOL network fee, so your wallet needs only USDC.

The server reads `accepted.network` off your payload, picks the matching requirement, verifies it with the facilitator (one facilitator settles both rails), runs the scan, and settles only if the scan succeeded. A 4xx or 5xx answer is not charged.

## 3. Paid retry → 200 with the report in-body

```
HTTP/1.1 200 OK
PAYMENT-RESPONSE: <base64 of {"success":true,"transaction":"5xY…","network":"solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1","payer":"7hF…"}>

{
  "report": {
    "payload": {
      "reportId": "scan_…",
      "source": "amadeus", "live": true, "scanned": 12,
      "candidates": [
        { "label": "B6 621 · nonstop · departs 2026-09-14T15:00", "priceUsd": 266.69,
          "savingsUsd": 145.31, "netSavingsUsd": 70.31,
          "improvements": ["$145.31 cheaper than what you paid", "1 fewer stop(s)"],
          "tradeoffs": ["different carrier (B6 vs AA) — loyalty status may not carry"] }
      ],
      "savings": { "grossUsd": 145.31, "cancellationFeeUsd": 75, "netUsd": 70.31, "pct": 17.1 },
      "rebookSteps": [ { "step": 1, "action": "book the replacement first", "detail": "…" } ],
      "verdict": "rebook",
      "reason": "Best option nets $70.31 after a $75 cancellation fee, clearing your $25 threshold."
    },
    "signature": "…"
  },
  "payment": { "success": true, "rail": "solana", "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "transaction": null, "amount": "10000" }
}
```

`payment.transaction` is `null` because the payment settles after the report is built; the transaction is in the header. Decode it to see which rail settled:

```bash
echo "<header value>" | base64 -d | jq
```

Pull just the decision:

```bash
curl -s … | jq '.report.payload | {verdict, reason, net: .savings.netUsd, live}'
```

## 4. Other domains

```bash
# Hotel stay
curl -X POST http://localhost:4043/scan -H 'content-type: application/json' -d '{
  "domain":"hotel",
  "current":{"cityCode":"PAR","checkIn":"2026-09-14","checkOut":"2026-09-16","adults":2,"pricePaidUsd":280,"hotelName":"Hotel Lumiere"},
  "minSavingsUsd":20
}'

# Campsite
curl -X POST http://localhost:4043/scan -H 'content-type: application/json' -d '{
  "domain":"campsite",
  "current":{"stateCode":"CA","query":"Yosemite","arrival":"2026-09-14","nights":2,"pricePaidUsd":35},
  "minSavingsUsd":5
}'
```

## 5. Free routes need no payment

```bash
curl -s http://localhost:4043/sources | jq
curl -s http://localhost:4043/healthz
curl -s http://localhost:4043/.well-known/x402 | jq
curl -s -X POST http://localhost:4043/verify \
  -H 'content-type: application/json' -d '{"payload":{…},"signature":"…"}'
```
