/**
 * Modifying or stopping one working order in ICICI's own book (Manjeet, 30 Nov 2026).
 *
 * Prod records what the trader confirmed and the execution worker sends it to ICICI once
 * (`POST /v1/broker-orders/commands`, NRAIAlgo-Python #450 — the same route the web live desk uses). Because
 * the command carries the broker's order id, the app can address any open order in the account, including one
 * placed in ICICI's own app, which is what the instruction journal never could.
 *
 * Two decisions live here rather than on the screen. Modify carries the price and the quantity only: the
 * order type the row was filed under is sent back unchanged, because ICICI's modify call needs a type with
 * every change and letting the trader swap it would be a different instruction than the one they placed. And
 * a row the app cannot address — no broker id yet, an exchange outside the four, no connected account read —
 * gets the reason instead of a button, so the screen never offers a press the server would refuse.
 */

import type { BrokerOrder } from "./hooks";

/** The order types the phone may modify. ICICI needs a trigger price for a stop-loss and the app does not offer one. */
export type AmendableType = "limit" | "market";

/** ICICI's own state for a recorded command. `requested` and `sending` are still moving. */
export type CommandState = "requested" | "sending" | "sent" | "rejected" | "failed" | "unknown";

/** One new value set for a working order, in the shape the route takes. */
export interface CommandChanges {
  orderType: AmendableType;
  quantity: number;
  price: string | null;
}

/** The body of `POST /v1/broker-orders/commands`. `changes` is present only for a modify. */
export interface CommandIn {
  id: string;
  provider: "icici";
  accountId: string;
  brokerOrderId: string;
  exchange: string;
  action: "cancel" | "modify";
  changes?: CommandChanges;
}

/** The row prod answers, narrowed to what the screen reads. Prod's view keeps snake_case keys. */
export interface BrokerCommand {
  id: string;
  action: "cancel" | "modify";
  broker_order_id: string;
  state: CommandState;
  message: string | null;
}

/** States the worker has finished with; `requested` and `sending` still have an answer coming. */
export const SETTLED_STATES: readonly CommandState[] = ["sent", "rejected", "failed", "unknown"];

/**
 * One read a second for this long. Prod gives ICICI 30 s per call plus up to 1 s before the worker picks the
 * command up, so 40 reads outlast a slow but answered call.
 */
export const COMMAND_WAIT_TRIES = 40;

/** The exchanges the route accepts, and the id shape ICICI stamps. Both are prod's own constraints. */
const EXCHANGES = new Set(["NSE", "NFO", "BSE", "BFO"]);
const ORDER_ID = /^[A-Za-z0-9_-]+$/;

/**
 * Whether the app can address this row at ICICI at all, and which account it is addressing.
 *
 * The reference is the broker's id, so a row ICICI has not stamped one yet — a few pre-acknowledgement states
 * do exactly that — is not the app's to change, however open it looks.
 *
 * The discriminator is a string, not a boolean: the phone's tsconfig runs with `strict: false`, and a boolean
 * discriminant does not narrow without strictNullChecks, so `ok: false` would leave the refusal's `reason`
 * un-nameable on the screen that has to print it.
 */
export type CommandTarget =
  | { ok: "addressable"; brokerOrderId: string; exchange: string; accountId: string }
  | { ok: "refused"; reason: string };

export function commandTarget(order: BrokerOrder, accountId: string | null): CommandTarget {
  const brokerOrderId = String(order.orderId ?? "").trim();
  if (!accountId) {
    return { ok: "refused", reason: "The app has not read which ICICI account is connected, so it cannot address an order at it." };
  }
  if (!brokerOrderId) {
    return { ok: "refused", reason: "ICICI has not stamped an order id on this row yet, so there is nothing to address at it." };
  }
  if (!ORDER_ID.test(brokerOrderId)) return { ok: "refused", reason: "The order id ICICI sent is not one the app can send back." };
  const exchange = String(order.exchange ?? "").trim().toUpperCase();
  if (!EXCHANGES.has(exchange)) {
    return { ok: "refused", reason: `ICICI lets the app change orders on ${[...EXCHANGES].join(", ")}; this row says ${exchange || "no exchange"}.` };
  }
  return { ok: "addressable", brokerOrderId, exchange, accountId };
}

export type AmendTarget =
  | { ok: "amendable"; orderType: AmendableType; quantity: string; price: string | null }
  | { ok: "refused"; reason: string };

/**
 * What Modify may start this row with, or why it does not touch it.
 *
 * A market order has no price to edit, so it gets the quantity field alone; a limit order gets both. Anything
 * else ICICI words — a stop-loss, whose trigger the app does not offer, or an order type it has not seen —
 * stays out of reach rather than being sent back with a half-filled change.
 */
export function amendTarget(order: BrokerOrder): AmendTarget {
  const filed = String(order.orderType ?? "").trim().toUpperCase();
  if (/^LIMIT/.test(filed)) {
    return { ok: "amendable", orderType: "limit", quantity: String(Math.abs(order.quantity) || ""), price: order.price ? order.price.toFixed(2) : "" };
  }
  if (/^(MARKET|MO)$/.test(filed)) {
    return { ok: "amendable", orderType: "market", quantity: String(Math.abs(order.quantity) || ""), price: null };
  }
  return {
    ok: "refused",
    reason: `This order was filed as ${filed || "an order type the app does not read"}. Modify covers a limit price and a quantity, and the quantity of a market order.`,
  };
}

/** The numbers as typed, before anything is judged. A market row carries no price field at all. */
export interface ModifyDraft {
  orderType: AmendableType;
  quantity: string;
  price: string;
}

/**
 * Why a press would be refused, in the trader's words, or null when it may be sent.
 *
 * Prod's route would answer the same refusal with a validation error, so a press the app can see failing is
 * never offered; the button is disabled with this line printed beside it.
 */
export function modifyProblem(draft: ModifyDraft): string | null {
  if (!/^\d+$/.test(draft.quantity.trim()) || Number(draft.quantity) <= 0) return "Enter a whole quantity.";
  if (draft.orderType === "market") return null;
  if (!(Number(draft.price.trim()) > 0)) return "Enter a limit price.";
  return null;
}

/** The new values, in the two-decimal strings the route takes. */
export function changesOf(draft: ModifyDraft): CommandChanges {
  return {
    orderType: draft.orderType,
    quantity: Number(draft.quantity.trim()),
    price: draft.orderType === "market" ? null : Number(draft.price.trim()).toFixed(2),
  };
}

/**
 * One command body. `reference` is fresh per press: a reply the app never received is not proof ICICI ignored
 * it, and sending the same change twice under two references is what a re-press after that sentence means.
 */
export function commandIn(target: Extract<CommandTarget, { ok: "addressable" }>, reference: string,
  action: "cancel" | "modify", changes: CommandChanges | null): CommandIn {
  return {
    id: reference,
    provider: "icici",
    accountId: target.accountId,
    brokerOrderId: target.brokerOrderId,
    exchange: target.exchange,
    action,
    ...(changes ? { changes } : {}),
  };
}

/**
 * ICICI's answer, in its own words wherever it has any.
 *
 * The refusal text is what the broker typed, not a sentence written here, because the trader has to be able to
 * match the row against what ICICI's own terminal says about it.
 */
export function commandOutcome(command: BrokerCommand, verb: string): string {
  switch (command.state) {
    case "sent": return command.message ? `ICICI: ${command.message}` : `ICICI accepted the ${verb}.`;
    case "rejected": case "failed": return command.message ?? `ICICI did not accept the ${verb}.`;
    case "unknown": return command.message ?? `ICICI's reply to the ${verb} was not received. Read the book below; it was not sent again.`;
    default: return `ICICI has not answered the ${verb} yet and it is still being sent. Read the book below before pressing again.`;
  }
}
