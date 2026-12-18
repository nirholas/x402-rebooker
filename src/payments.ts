// Dual-rail x402 v2 paywall — USDC on Base (EVM) *and* USDC on Solana (SVM).
//
// Identical in shape across every repo in the x402 Suite. One middleware,
// `paywall(routePrices, opts)`, that:
//
//   1. Answers an unpaid request with `402`: the x402 v2 `PaymentRequired`
//      object goes out in the `PAYMENT-REQUIRED` header (base64) and as the
//      JSON body. Its `accepts` array holds BOTH rails (CAIP-2 networks), so
//      the client pays with whichever wallet it has.
//   2. On a retry carrying `PAYMENT-SIGNATURE`, matches the payload's
//      `accepted` requirement and verifies it with the facilitator (one
//      facilitator settles both rails).
//   3. Settles. By default the route runs first and the payment is settled
//      only if it answered below 400, so a buyer is never charged for an error
//      (the x402 v2 "verify → handler → settle" flow). Routes listed in
//      `opts.settleFirst` settle BEFORE the handler instead, for handlers that
//      need the settled transaction or must know the funds moved before they
//      act. Either way the receipt goes back in `PAYMENT-RESPONSE`.
//
// The protocol details (headers, CAIP-2 networks, asset addresses, the Solana
// fee payer, the Bazaar extension) live in `./x402.ts`, on the official
// `@x402/*` packages. If a rail is misconfigured (bad or missing payTo) or the
// facilitator cannot settle it, it is omitted from `accepts` and logged,
// rather than crashing the server.

import type { NextFunction, Request, RequestHandler, Response } from "express";
import * as x402 from "./x402.js";

/** Suite default receive addresses. Override with env to get paid yourself. */
export { DEFAULT_EVM_PAY_TO, DEFAULT_SOLANA_PAY_TO } from "./x402.js";

export interface PaywallOptions {
  /** Human name of this service, used in the 402 `resource.description`. */
  service: string;
  /** Absolute base URL used to build the `resource.url` field. */
  baseUrl?: string;
  /** Optional per-route descriptions, keyed exactly like `routePrices`. */
  descriptions?: Record<string, string>;
  /**
   * Optional per-route input/output schemas, keyed exactly like `routePrices`.
   * Each is published as the x402 v2 Bazaar discovery extension
   * (`extensions.bazaar`) in the 402 challenge.
   */
  schemas?: Record<string, RouteSchema>;
  /**
   * Route keys (exactly as in `routePrices`) that settle BEFORE the handler
   * runs. Use only for handlers that need the settled transaction (they store
   * or sign it) or must know the funds actually moved before acting; every
   * other route settles after the handler answers below 400.
   */
  settleFirst?: string[];
}

export interface RailInfo {
  rail: "evm" | "solana";
  /** CAIP-2 network id, e.g. `eip155:84532`. */
  network: string;
  payTo: string;
  /** The facilitator that verifies + settles this rail (one for both rails). */
  facilitator: string;
}

/**
 * `"GET /products"` → `"$0.002"`. Keys are `<METHOD> <path>`; a path segment of
 * `*` or `:name` matches any single segment, so `"POST /pools/:id/pay"` covers
 * `POST /pools/pool_abc/pay`.
 */
export type RoutePrices = Record<string, string>;

/**
 * The invocation contract for one paid route: how to call it, and what the 200
 * body looks like. Published in the 402 challenge as the x402 v2 Bazaar
 * discovery extension so an agent can construct a valid request straight from
 * the challenge, without fetching `openapi.json` first. Generated into
 * `schemas.ts` from the OpenAPI document so spec and runtime cannot drift.
 */
export interface RouteSchema {
  /** `{type:"http", method, queryParams|bodyType+bodyFields, pathParams?}`. */
  input: Record<string, unknown>;
  /** JSON Schema of the 200 response body. */
  output: Record<string, unknown>;
}

/** Which rails this process will advertise (configured, and settled by the facilitator). */
export function activeRails(): RailInfo[] {
  return x402.rails().map((r) => ({
    rail: r.rail,
    network: r.network,
    payTo: r.payTo,
    facilitator: x402.facilitatorUrl(),
  }));
}

/** True when either rail still pays the Suite's public receive address. */
export function usingSuiteDefaultPayTo(): boolean {
  return x402
    .configuredRailList()
    .some((r) => r.payTo === (r.rail === "evm" ? x402.DEFAULT_EVM_PAY_TO : x402.DEFAULT_SOLANA_PAY_TO));
}

/**
 * The payment receipt the route handler sees on `res.locals.x402`. The
 * receipt sent to the client in `PAYMENT-RESPONSE` is the facilitator's
 * `SettleResponse` (`success`, `transaction`, `network`, `payer`).
 */
export interface PaymentReceipt {
  success: true;
  rail: "evm" | "solana";
  /** CAIP-2 network id. */
  network: string;
  /** The facilitator that verified + settled this payment. */
  facilitator: string;
  /**
   * Settlement tx hash / signature. Set before the handler runs on
   * `settleFirst` routes; on every other route it is `null` while the handler
   * runs (settlement happens after it answers) and is in `PAYMENT-RESPONSE`.
   */
  transaction: string | null;
  payer: string | null;
  /** USDC atomic units (6 decimals). */
  amount: string;
  asset: "USDC";
}

/**
 * The payment receipt for the request currently being handled, so a route can
 * fold the rail (and, on settle-first routes, the tx) into the artifact it
 * returns. `null` on free routes.
 */
export function paymentReceipt(res: Response): PaymentReceipt | null {
  return (res.locals?.x402 as PaymentReceipt | undefined) ?? null;
}

/**
 * Match a `<METHOD> <path>` route key against a live request. `*` and `:name`
 * segments are wildcards; everything else must match literally.
 */
function routeMatches(pattern: string, method: string, path: string): boolean {
  const space = pattern.indexOf(" ");
  if (space === -1) return false;
  const patMethod = pattern.slice(0, space).toUpperCase();
  const patPath = pattern.slice(space + 1).trim();
  if (patMethod !== "*" && patMethod !== method.toUpperCase()) return false;

  const want = patPath.split("/").filter(Boolean);
  const got = path.split("/").filter(Boolean);
  if (want.length !== got.length) return false;
  return want.every((seg, i) => seg === "*" || seg.startsWith(":") || seg === got[i]);
}

/** The route key covering this request, or undefined when the route is free. */
function matchRoute(routePrices: RoutePrices, method: string, path: string): string | undefined {
  const exact = `${method.toUpperCase()} ${path}`;
  if (routePrices[exact]) return exact;
  return Object.keys(routePrices).find((k) => routeMatches(k, method, path));
}

function resourceUrl(req: Request, baseUrl?: string): string {
  if (baseUrl) return `${baseUrl.replace(/\/+$/, "")}${req.path}`;
  const proto = (req.headers["x-forwarded-proto"] as string) ?? req.protocol ?? "http";
  return `${proto}://${req.headers.host ?? "localhost"}${req.path}`;
}

/** Browsers may read the challenge and the receipt. */
function exposeX402Headers(res: Response): void {
  res.setHeader("Access-Control-Expose-Headers", x402.X402_CORS.exposeHeaders.join(", "));
}

/**
 * Express middleware. Routes absent from `routePrices` stay free.
 *
 *   app.use(paywall({ "GET /check": "$0.002" }, { service: "x402-price-watch" }));
 */
export function paywall(routePrices: RoutePrices, opts: PaywallOptions): RequestHandler {
  const describe = (key: string) => opts.descriptions?.[key] ?? `${opts.service}: ${key}`;
  const settleFirst = new Set(opts.settleFirst ?? []);

  return async function paywallMiddleware(req: Request, res: Response, next: NextFunction) {
    const key = matchRoute(routePrices, req.method, req.path);
    if (!key) return next(); // free route
    const price = routePrices[key];

    const resource: x402.ResourceDescription = {
      url: resourceUrl(req, opts.baseUrl ?? process.env.PUBLIC_BASE_URL),
      description: describe(key),
      mimeType: "application/json",
      serviceName: opts.service,
    };

    // Amounts are USDC atomic units (6 decimals) — `$0.002` → `"2000"`.
    let accepts: x402.PaymentRequirements[];
    try {
      accepts = await x402.buildAccepts({ price, maxTimeoutSeconds: 60 });
    } catch (err) {
      res.status(503).json({
        error: "facilitator_unavailable",
        message: `could not reach the x402 facilitator: ${(err as Error).message}`,
      });
      return;
    }

    if (accepts.length === 0) {
      res.status(500).json({
        error: "no_payment_rail",
        message:
          "No payment rail is configured (or the facilitator settles none of them). Set PAY_TO_ADDRESS and/or SOLANA_PAY_TO_ADDRESS, and FACILITATOR_URL.",
      });
      return;
    }

    exposeX402Headers(res);
    const extensions = x402.bazaarExtension(opts.schemas?.[key]);
    const challenge = async (error?: string): Promise<void> =>
      x402.sendPaymentRequired(
        res,
        await x402.paymentRequired(accepts, resource, error ?? "PAYMENT-SIGNATURE header is required", extensions),
      );

    // ---- Decode the payment payload ----
    const payment = x402.readPayment(req);
    if (payment.status === "none") return challenge();
    if (payment.status === "invalid") return challenge(payment.error);
    const payload = payment.payload;

    // ---- Pick the requirement matching the rail the client chose ----
    const requirement = x402.matchRequirement(accepts, payload);
    if (!requirement) {
      return challenge(
        `unsupported rail: this endpoint does not accept ${payload.accepted.scheme} on ${payload.accepted.network} at this price`,
      );
    }

    // ---- Verify ----
    let payer: string | null = null;
    try {
      const verification = await x402.verifyPayment(payload, requirement);
      if (!verification.isValid) {
        return challenge(`payment rejected: ${verification.invalidReason ?? "unknown reason"}`);
      }
      payer = verification.payer ?? null;
    } catch (err) {
      res.status(502).json({
        error: "facilitator_unreachable",
        message: `could not verify payment: ${(err as Error).message}`,
      });
      return;
    }

    const receipt: PaymentReceipt = {
      success: true,
      rail: x402.isSolana(requirement.network) ? "solana" : "evm",
      network: requirement.network,
      facilitator: x402.facilitatorUrl(),
      transaction: null,
      payer,
      amount: requirement.amount,
      asset: "USDC",
    };

    if (settleFirst.has(key)) {
      // ---- Settle, then hand off to the route (see `PaywallOptions.settleFirst`) ----
      try {
        const settlement = await x402.settlePayment(payload, requirement);
        if (!settlement.success) {
          return challenge(`settlement failed: ${settlement.errorReason ?? "unknown reason"}`);
        }
        receipt.transaction = settlement.transaction || null;
        receipt.payer = settlement.payer ?? receipt.payer;
        x402.setPaymentResponse(res, settlement);
      } catch (err) {
        res.status(502).json({
          error: "settlement_error",
          message: `could not settle payment: ${(err as Error).message}`,
        });
        return;
      }
      res.locals.x402 = receipt;
      return next();
    }

    // ---- Run the route; settle only if it answered below 400 ----
    res.locals.x402 = receipt;
    x402.settleOnSuccess(res, payload, requirement, {
      onSettled: (s) => {
        receipt.transaction = s.transaction || null;
        receipt.payer = s.payer ?? receipt.payer;
      },
    });
    next();
  };
}
