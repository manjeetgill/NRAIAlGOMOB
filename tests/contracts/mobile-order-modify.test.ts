import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import {
  COMMAND_WAIT_TRIES, SETTLED_STATES, amendTarget, changesOf, commandIn, commandOutcome,
  commandTarget, modifyProblem,
} from "../../packages/shared/src/api/broker-command.ts";

const root = resolve(__dirname, "../..");
const hooks = readFileSync(resolve(root, "packages/shared/src/api/hooks.ts"), "utf8");
const screen = readFileSync(resolve(root, "apps/mobile/app/(tabs)/orders.tsx"), "utf8");
const index = readFileSync(resolve(root, "packages/shared/src/api/index.ts"), "utf8");

/**
 * Changing an open order at ICICI from the phone (NRAIAlGOMOB, 30 Nov 2026).
 *
 * Prod #450 put `POST /v1/broker-orders/commands` behind the same route the web live desk uses: the phone
 * names the order by the id ICICI stamped, and the execution worker writes it once. That single fact is what
 * lets the app offer a change on a row it never placed, and it is why the app may not invent anything the
 * route does not take — a type the trader swapped, a price on a market order, a command replayed under the
 * same reference.
 */

const account = "ACC-1";
const open = (over = {}) => ({
  orderId: "9001", provider: "icici", exchange: "NFO", symbol: "NIFTY26NOV25600CE", side: "BUY",
  product: "M", orderType: "LIMIT", quantity: 130, price: 96.5, filledQuantity: 0,
  status: "OPEN", timestamp: "26-Nov-2026 14:52:03", message: null, ...over,
});

describe("A row is addressed by the id ICICI stamped", () => {
  it("sends the four fields the route needs and nothing the trader has to trust", () => {
    const target = commandTarget(open() as never, account);
    expect(target).toEqual({ ok: "addressable", brokerOrderId: "9001", exchange: "NFO", accountId: account });
  });

  it("refuses a row before the broker has named it", () => {
    expect(commandTarget(open({ orderId: "  " }) as never, account)).toEqual({
      ok: "refused",
      reason: "ICICI has not stamped an order id on this row yet, so there is nothing to address at it.",
    });
  });

  it("refuses an id the route could not take back", () => {
    // An id with a space or a slash cannot go into a path or a broker lookup; printing the reason beats
    // sending a body prod would reject with a validation error the trader cannot act on.
    expect(commandTarget(open({ orderId: "9001/2" }) as never, account).ok).toBe("refused");
  });

  it("refuses an exchange outside the four the route accepts", () => {
    const answer = commandTarget(open({ exchange: "MCX" }) as never, account);
    expect(answer.ok).toBe("refused");
    expect((answer as { reason: string }).reason).toContain("MCX");
  });

  it("names a missing account read as its own reason", () => {
    expect(commandTarget(open() as never, null)).toEqual({
      ok: "refused",
      reason: "The app has not read which ICICI account is connected, so it cannot address an order at it.",
    });
  });
});

describe("Modify reaches a price and a quantity, and says so where it cannot", () => {
  it("starts a limit row with both numbers as the broker has them", () => {
    expect(amendTarget(open() as never)).toEqual({ ok: "amendable", orderType: "limit", quantity: "130", price: "96.50" });
  });

  it("starts a market row with the quantity alone", () => {
    // A market order has no price to edit; an empty field the trader would have to fill would be an invented
    // requirement, and prod forbids a price on a market change.
    expect(amendTarget(open({ orderType: "MARKET", price: 0 }) as never))
      .toEqual({ ok: "amendable", orderType: "market", quantity: "130", price: null });
  });

  it("keeps its hands off a stop-loss, whose trigger the app does not offer", () => {
    for (const orderType of ["SL", "SL-M", "AMO"]) {
      const answer = amendTarget(open({ orderType }) as never);
      expect(answer.ok).toBe("refused");
      expect((answer as { reason: string }).reason).toContain(orderType);
    }
  });

  it("refuses a draft the route would reject, in words the trader can fix", () => {
    expect(modifyProblem({ orderType: "limit", quantity: "0", price: "96.50" })).toBe("Enter a whole quantity.");
    expect(modifyProblem({ orderType: "limit", quantity: "1.5", price: "96.50" })).toBe("Enter a whole quantity.");
    expect(modifyProblem({ orderType: "limit", quantity: "130", price: "" })).toBe("Enter a limit price.");
    expect(modifyProblem({ orderType: "limit", quantity: "130", price: "0" })).toBe("Enter a limit price.");
    expect(modifyProblem({ orderType: "market", quantity: "130", price: "" })).toBeNull();
    expect(modifyProblem({ orderType: "limit", quantity: " 130 ", price: " 96.5 " })).toBeNull();
  });

  it("sends the price as the two-decimal string the route takes, and never one for a market order", () => {
    expect(changesOf({ orderType: "limit", quantity: "130", price: "96.5" })).toEqual({ orderType: "limit", quantity: 130, price: "96.50" });
    expect(changesOf({ orderType: "market", quantity: "65", price: "ignored" })).toEqual({ orderType: "market", quantity: 65, price: null });
  });
});

describe("The command body is the web desk's body", () => {
  const target = commandTarget(open() as never, account) as Extract<ReturnType<typeof commandTarget>, { ok: "addressable" }>;

  it("carries the reference, provider, account, order and exchange", () => {
    expect(commandIn(target, "ref-1", "cancel", null)).toEqual({
      id: "ref-1", provider: "icici", accountId: account, brokerOrderId: "9001", exchange: "NFO", action: "cancel",
    });
  });

  it("omits the changes key for a cancel instead of sending an empty one", () => {
    expect("changes" in commandIn(target, "ref-1", "cancel", null)).toBe(false);
    expect(commandIn(target, "ref-2", "modify", { orderType: "limit", quantity: 130, price: "96.50" }).changes)
      .toEqual({ orderType: "limit", quantity: 130, price: "96.50" });
  });
});

describe("ICICI's answer is printed as the answer, not as a 202", () => {
  const command = (over = {}) => ({ id: "x", action: "cancel", broker_order_id: "9001", state: "sent", message: null, ...over });

  it("prefers the broker's own sentence wherever it has one", () => {
    expect(commandOutcome(command({ message: "Order modified" }) as never, "change")).toBe("ICICI: Order modified");
    expect(commandOutcome(command({ state: "rejected", message: "Beyond the price band" }) as never, "change"))
      .toBe("Beyond the price band");
  });

  it("words the states the broker left blank", () => {
    expect(commandOutcome(command() as never, "cancel")).toBe("ICICI accepted the cancel.");
    expect(commandOutcome(command({ state: "failed" }) as never, "change")).toBe("ICICI did not accept the change.");
    expect(commandOutcome(command({ state: "unknown" }) as never, "cancel")).toContain("it was not sent again");
    expect(commandOutcome(command({ state: "sending" }) as never, "change")).toBe("ICICI has not answered the change yet and it is still being sent. Read the book below before pressing again.");
  });

  it("treats only the finished states as settled", () => {
    expect(SETTLED_STATES).toEqual(["sent", "rejected", "failed", "unknown"]);
    expect(COMMAND_WAIT_TRIES).toBe(40);
  });
});

describe("The hook waits for the worker instead of reading an acceptance", () => {
  it("posts to the route #450 shipped and polls the row it returned", () => {
    expect(hooks).toContain('client.post<BrokerCommand>("/v1/broker-orders/commands", body)');
    expect(hooks).toContain("client.get<BrokerCommand>(`/v1/broker-orders/commands/${encodeURIComponent(command.id)}`)");
    expect(hooks).toContain("for (let i = 0; i < COMMAND_WAIT_TRIES && !SETTLED_STATES.includes(command.state); i++)");
  });

  it("sends once: no retry, so an unanswered reply is left as unknown", () => {
    // A reply the app never received is not proof ICICI ignored it, and a second command under a second
    // reference could be the same change applied twice. The screen says so; the hook must not paper over it.
    expect(hooks).toMatch(/useBrokerOrderCommand[\s\S]{0,900}retry:\s*false|useBrokerOrderCommand[\s\S]{0,900}\.\.\.options/);
    expect(hooks.match(/mutationFn: async \(body: CommandIn\)/g)).toHaveLength(1);
  });

  it("re-reads the broker book from inside the mutation", () => {
    expect(hooks).toMatch(/useBrokerOrderCommand[\s\S]{0,800}void readFreshOrders\(\);[\s\S]{0,200}queryKeys\.orders\.intents\(\)/);
  });

  it("is exposed on the api object and in the barrel the screens import from", () => {
    expect(hooks).toMatch(/useCancelGtt,\s*\n\s*useBrokerOrderCommand,/);
    for (const name of ["amendTarget", "commandIn", "commandOutcome", "commandTarget", "changesOf", "modifyProblem"]) {
      expect(index).toContain(`${name},`);
    }
    expect(index).toContain('from "./broker-command"');
  });
});

describe("The Orders card sends the change and prints the reply", () => {
  it("labels the press Modify and takes the price and the quantity", () => {
    expect(screen).toContain("<Text style={[styles.actionText, styles.modifyText]}>Modify</Text>");
    expect(screen).toContain("accessibilityLabel=\"New limit price\"");
    expect(screen).toContain("accessibilityLabel=\"New quantity\"");
    expect(screen).toContain("Send change");
  });

  it("holds the price field back for a market row rather than demanding one", () => {
    expect(screen).toContain("modifySheet.draft.orderType === \"limit\" ? (");
  });

  it("takes the order type from the row and never lets the trader change it", () => {
    expect(screen).toContain("draft: { orderType: amend.orderType, quantity: amend.quantity, price: amend.price ?? \"\" }");
    expect(screen).toContain("The order type stays as filed, and what has already filled is never reversed.");
    expect(screen).not.toContain("orderType: value");
  });

  it("disables the press with the reason printed, so a dead button is never mute", () => {
    expect(screen).toContain("const modifyBlock = modifySheet ? modifyProblem(modifySheet.draft) : null;");
    expect(screen).toContain("disabled={cancelling || !!modifyBlock}");
    expect(screen).toContain("{modifyBlock ? <Text style={styles.small}>{modifyBlock}</Text> : null}");
  });

  it("uses a fresh reference per press", () => {
    expect(screen.match(/newClientId\(\)/g)).toHaveLength(2);
    expect(screen).toContain('commandIn(sheet.target, newClientId(), "modify", changesOf(sheet.draft))');
  });

  it("keeps ICICI's reply on the card after the sheet closes", () => {
    // The book re-reads a moment later, but only the reply tells the trader that a change they pressed was
    // refused; without it a refusal reads as a change that held.
    expect(screen).toContain("setCommandNote(prev => ({ ...prev, [body.brokerOrderId]: { text: commandOutcome(answer, verb), held: answer.state === \"sent\" } }))");
    expect(screen).toContain("if (answer.state === \"sent\") setSheet(null);");
    expect(screen).toContain("note.held ? styles.noteGood : styles.noteBad");
  });

  it("prints a refusal inside the sheet that is still open, not only on the card behind it", () => {
    // The refused numbers are on screen and the sheet stays up, so the sentence has to be in it: a reason read
    // behind a modal is a reason the trader presses through. A reply still on its way is not a refusal, so an
    // unsettled state says nothing here rather than dressing a wait up as a failure.
    expect(screen).toContain("else setCancelError(commandOutcome(answer, verb));");
    expect(screen).toContain("{cancelError ? <Text style={styles.alert}>{cancelError}</Text> : null}");
  });

  it("holds the sheet's own words while the panel slides out", () => {
    // A Modal keeps its children mounted for the exit animation, so drawing them from `sheet` alone would show
    // an empty form with the wrong buttons for the length of the slide. The press still reads `sheet`, which is
    // why a tap landing during the exit sends nothing.
    expect(screen).toContain("const shownSheet = sheet ?? lastSheet.current;");
    expect(screen).toContain("const orderSheet = shownSheet?.kind === \"order\" ? shownSheet : null;");
    expect(screen).toContain("const modifySheet = shownSheet?.kind === \"modify\" ? shownSheet : null;");
    expect(screen).toContain("if (!sheet || cancelling) return;");
  });
});
