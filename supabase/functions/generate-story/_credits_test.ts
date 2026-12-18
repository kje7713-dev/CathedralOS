import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { availableCredits, normalizeUserEntitlement, SupabaseCreditStore } from "./_credits.ts";

Deno.test("normalizeUserEntitlement converts PostgREST NUMERIC strings before arithmetic", () => {
  const entitlement = normalizeUserEntitlement({
    user_id: "u", plan_name: "free", is_pro: false,
    monthly_credit_allowance: "90.728480",
    purchased_credit_balance: "5.500000",
    current_period_start: null, current_period_end: null,
    entitlement_source: "test", updated_at: "2026-09-15T00:00:00Z",
  });
  assertEquals(entitlement.monthly_credit_allowance, 90.72848);
  assertEquals(entitlement.purchased_credit_balance, 5.5);
  assertEquals(availableCredits(entitlement), 96.22848);
});


const staleEntitlement = normalizeUserEntitlement({
  user_id: "u", monthly_credit_allowance: 100, purchased_credit_balance: 200,
});
const committedEntitlement = {
  user_id: "u", monthly_credit_allowance: "0", purchased_credit_balance: "3.25",
};

Deno.test("Direct charge sends one atomic RPC and returns the committed balance, not its stale snapshot", async () => {
  const calls: unknown[] = [];
  const store = new SupabaseCreditStore({
    rpc(name: string, args: unknown) {
      calls.push([name, args]);
      return Promise.resolve({ data: [committedEntitlement], error: null });
    },
  });
  const ent = await store.charge("u", 2.5, staleEntitlement, "output");
  assertEquals(calls, [["charge_generation_credits", {
    p_user_id: "u", p_cost: 2.5, p_output_id: "output", p_export_job_id: null,
  }]]);
  assertEquals(availableCredits(ent), 3.25);
});

Deno.test("Direct charge never reports success for RPC failure or missing receipt", async () => {
  for (const reply of [
    { data: null, error: { message: "ledger insert failed" } },
    { data: [], error: null },
  ]) {
    const store = new SupabaseCreditStore({ rpc: () => Promise.resolve(reply) });
    let rejected = false;
    try { await store.charge("u", 2, staleEntitlement, null); }
    catch { rejected = true; }
    assertEquals(rejected, true);
  }
});

Deno.test("Export reservation, settlement and release each use a single authoritative transaction", async () => {
  const actions: string[] = [];
  const store = new SupabaseCreditStore({
    rpc(name: string, args: { p_action: string }) {
      assertEquals(name, "mutate_export_credit_reservation");
      actions.push(args.p_action);
      return Promise.resolve({ data: [{ entitlement: committedEntitlement, already_reserved: true }], error: null });
    },
  });
  assertEquals(await store.reserve("u", 20, "job"), { remainingCredits: 3.25, alreadyReserved: true });
  assertEquals(availableCredits(await store.settleReservation("u", 20, "job")), 3.25);
  await store.refundReservation("u", "job");
  assertEquals(actions, ["reserve", "settle", "release"]);
});

Deno.test("Export credit mutations propagate database errors instead of reporting success", async () => {
  const store = new SupabaseCreditStore({
    rpc: () => Promise.resolve({ data: null, error: { message: "ledger failure" } }),
  });
  for (const action of [
    () => store.reserve("u", 20, "job"),
    () => store.settleReservation("u", 20, "job"),
    () => store.refundReservation("u", "job"),
  ]) {
    let rejected = false;
    try { await action(); } catch { rejected = true; }
    assertEquals(rejected, true);
  }
});
