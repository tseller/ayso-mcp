import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { QboClient } from "./qbo-client.js";
import { registerQboTransactionTools, changedPaths } from "./tools/qbo-transactions.js";
import type { ToolResult } from "./tool-logging.js";

/**
 * Issue #87: QuickBooks' bank feed dates a Chase "Credit Return" with the
 * original payment's date, and neither update tool could move it, so every
 * month-end between the two dates disagreed with the bank.
 */

type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;

/** Invented records shaped like the live ones — this repository is public. */
const records = (): Record<string, Record<string, unknown>> => ({
  "/deposit/901": {
    Deposit: {
      Id: "901",
      SyncToken: "2",
      TxnDate: "2026-07-28",
      DepositToAccountRef: { value: "14", name: "Checking" },
      PrivateNote: "Credit return",
      TotalAmt: 82.1,
      MetaData: { LastUpdatedTime: "2026-08-01T10:00:00-07:00" },
      Line: [
        {
          Id: "1",
          LineNum: 1,
          Amount: 82.1,
          DetailType: "DepositLineDetail",
          DepositLineDetail: { AccountRef: { value: "88", name: "Refunds" }, ClassRef: { value: "5" } },
        },
      ],
    },
  },
  "/purchase/902": {
    Purchase: {
      Id: "902",
      SyncToken: "0",
      TxnDate: "2026-09-13",
      PaymentType: "Check",
      AccountRef: { value: "14", name: "Checking" },
      TotalAmt: 40,
      MetaData: { LastUpdatedTime: "2026-09-14T10:00:00-07:00" },
      Line: [
        {
          Id: "1",
          Amount: 40,
          DetailType: "AccountBasedExpenseLineDetail",
          AccountBasedExpenseLineDetail: { AccountRef: { value: "103" }, TaxCodeRef: { value: "NON" } },
        },
      ],
    },
  },
});

/** A QBO that holds records and applies a sparse update the way QBO does. */
function harness() {
  const tools = new Map<string, { schema: z.ZodType; handler: Handler }>();
  const server = {
    registerTool: (name: string, config: { inputSchema: z.ZodType }, handler: Handler) =>
      tools.set(name, { schema: config.inputSchema, handler }),
  };
  const store = records();
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const client = Object.create(QboClient.prototype) as QboClient;
  (client as unknown as { request: QboClient["request"] }).request = (async (
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ) => {
    if (method === "GET") return structuredClone(store[path]);
    posts.push({ path, body: body! });
    const key = `${path}/${body!.Id}`;
    const kind = Object.keys(store[key])[0];
    const { sparse: _sparse, ...fields } = body!;
    const saved = {
      ...store[key][kind] as Record<string, unknown>,
      ...fields,
      SyncToken: String(Number(body!.SyncToken) + 1),
      MetaData: { LastUpdatedTime: "2026-12-11T10:00:00-08:00" },
    };
    store[key] = { [kind]: saved };
    return structuredClone(store[key]);
  }) as QboClient["request"];
  registerQboTransactionTools(server as unknown as Parameters<typeof registerQboTransactionTools>[0], client);
  return { tools, posts, store };
}

test("a date-only deposit update sends the date and nothing else it was not required to", async () => {
  const { tools, posts, store } = harness();
  const res = await tools.get("qbo_update_deposit")!.handler({ id: "901", txnDate: "2026-11-02" });
  assert.equal(res.isError, undefined, res.content[0].text);
  assert.deepEqual(posts[0].body, {
    Id: "901",
    SyncToken: "2",
    sparse: true,
    DepositToAccountRef: { value: "14", name: "Checking" },
    TxnDate: "2026-11-02",
  });
  const out = JSON.parse(res.content[0].text);
  assert.deepEqual(out.changed, ["TxnDate"]);
  const saved = store["/deposit/901"].Deposit as Record<string, unknown>;
  assert.equal(saved.TxnDate, "2026-11-02");
  assert.equal(saved.PrivateNote, "Credit return");
  assert.deepEqual(saved.Line, records()["/deposit/901"].Deposit.Line);
});

test("a date-only purchase update sends the date and nothing else it was not required to", async () => {
  const { tools, posts } = harness();
  const res = await tools.get("qbo_update_purchase")!.handler({ id: "902", txnDate: "2026-10-07" });
  assert.equal(res.isError, undefined, res.content[0].text);
  assert.deepEqual(posts[0].body, {
    Id: "902",
    SyncToken: "0",
    sparse: true,
    PaymentType: "Check",
    AccountRef: { value: "14", name: "Checking" },
    TxnDate: "2026-10-07",
  });
  assert.deepEqual(JSON.parse(res.content[0].text).changed, ["TxnDate"]);
});

test("an update with no txnDate leaves the date alone", async () => {
  const { tools, posts } = harness();
  await tools.get("qbo_update_deposit")!.handler({ id: "901", memo: "noted" });
  assert.equal("TxnDate" in posts[0].body, false);
});

test("every tool that takes a txnDate refuses one that is not a real YYYY-MM-DD date", () => {
  const { tools } = harness();
  const withDate = [...tools].filter(([, t]) => "txnDate" in ((t.schema as z.ZodObject).shape ?? {}));
  assert.deepEqual(
    withDate.map(([n]) => n).sort(),
    [
      "qbo_create_deposit",
      "qbo_create_journal_entry",
      "qbo_create_purchase",
      "qbo_create_transfer",
      "qbo_update_deposit",
      "qbo_update_purchase",
    ],
  );
  for (const [name, { schema }] of withDate) {
    const shape = (schema as z.ZodObject).shape as Record<string, z.ZodType>;
    for (const bad of ["11/02/2026", "2026-11-2", "2026-02-30", "2026-13-01"]) {
      assert.equal(shape.txnDate.safeParse(bad).success, false, `${name} accepted ${bad}`);
    }
    assert.equal(shape.txnDate.safeParse("2026-11-02").success, true, name);
    assert.equal(shape.txnDate.safeParse(undefined).success, true, name);
  }
});

test("changedPaths ignores the bookkeeping QBO moves on every write", () => {
  const before = { TxnDate: "2026-07-28", SyncToken: "2", MetaData: { LastUpdatedTime: "a" }, Line: [{ Amount: 1 }] };
  const after = { TxnDate: "2026-11-02", SyncToken: "3", MetaData: { LastUpdatedTime: "b" }, Line: [{ Amount: 1 }] };
  assert.deepEqual(changedPaths(before, after), ["TxnDate"]);
  assert.deepEqual(changedPaths(before, { ...after, Line: [{ Amount: 2 }] }), ["TxnDate", "Line.0.Amount"]);
});
