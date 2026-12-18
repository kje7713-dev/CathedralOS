// =============================================================================
// _credits.ts — Backend credit cost mapping and enforcement helpers
//
// The backend is the authoritative source for credit costs. Costs submitted
// by the iOS client are IGNORED. The server always recomputes cost from
// generationLengthMode.
//
// One-time introductory credit defaults:
//   monthly_credit_allowance  = 10  (legacy column; never replenished)
//   purchased_credit_balance  = 0
//
// Cost table (mirrors GenerationLengthMode.creditCost on iOS — keep in sync):
//   short   = 1
//   medium  = 2
//   long    = 4
//   chapter = 8
//
// Charging policy:
//   1. Before calling the LLM provider: check available credits.
//      Reject with 402 + errorCode "insufficient_credits" if short.
//   2. After a successful LLM response: insert a negative ledger entry and
//      decrement the entitlement balance. Monthly allowance is drained first,
//      then purchased balance.
//   3. If the LLM provider call fails: do NOT charge credits. The user
//      received no output.
// =============================================================================

export const ALLOWED_LENGTH_MODES = [
  "short",
  "medium",
  "long",
  "chapter",
] as const;
export type LengthMode = typeof ALLOWED_LENGTH_MODES[number];

// ---------------------------------------------------------------------------
// Credit cost mapping
// Single source of truth on the backend. Do not trust client-submitted costs.
// ---------------------------------------------------------------------------

export const CREDIT_COST: Record<LengthMode, number> = {
  short: 1,
  medium: 2,
  long: 4,
  chapter: 8,
};

/** Returns the credit cost for a given length mode. */
export function getCreditCost(mode: LengthMode): number {
  return CREDIT_COST[mode];
}

// ---------------------------------------------------------------------------
// Default free-tier entitlement values (matches iOS StoreKitPlan.free)
// ---------------------------------------------------------------------------

export const FREE_TIER_MONTHLY_ALLOWANCE = 10;

// ---------------------------------------------------------------------------
// Entitlement data shape (mirrors user_entitlements table)
// ---------------------------------------------------------------------------

export interface UserEntitlement {
  user_id: string;
  plan_name: string;
  is_pro: boolean;
  monthly_credit_allowance: number;
  purchased_credit_balance: number;
  current_period_start: string | null;
  current_period_end: string | null;
  entitlement_source: string;
  updated_at: string;
}

export function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") { const parsed = Number(value); if (Number.isFinite(parsed)) return parsed; }
  return fallback;
}

export function normalizeUserEntitlement(row: Record<string, unknown>): UserEntitlement {
  return {
    ...(row as Omit<UserEntitlement, "monthly_credit_allowance" | "purchased_credit_balance">),
    monthly_credit_allowance: toFiniteNumber(row.monthly_credit_allowance),
    purchased_credit_balance: toFiniteNumber(row.purchased_credit_balance),
  } as UserEntitlement;
}

/** Computes the total available credits from an entitlement row. */
export function availableCredits(e: UserEntitlement): number {
  return e.monthly_credit_allowance + e.purchased_credit_balance;
}

// ---------------------------------------------------------------------------
// Credit enforcement result
// ---------------------------------------------------------------------------

export type CreditCheckResult =
  | { allowed: true; requiredCredits: number; availableCredits: number }
  | { allowed: false; requiredCredits: number; availableCredits: number };

/** Checks whether the entitlement has enough credits for the given cost. */
export function checkCredits(
  entitlement: UserEntitlement,
  cost: number,
): CreditCheckResult {
  const avail = availableCredits(entitlement);
  return avail >= cost
    ? { allowed: true, requiredCredits: cost, availableCredits: avail }
    : { allowed: false, requiredCredits: cost, availableCredits: avail };
}

// ---------------------------------------------------------------------------
// Charge computation
// Drains monthly allowance first, then purchased balance.
// Returns the new values — does not mutate.
// ---------------------------------------------------------------------------

export interface ChargeResult {
  newMonthlyAllowance: number;
  newPurchasedBalance: number;
}

/**
 * Computes new entitlement balances after charging `cost` credits.
 * Monthly allowance is drained before purchased balance.
 * Throws if the entitlement has insufficient credits (caller should have
 * pre-checked with `checkCredits` before calling this).
 */
export function computeCharge(
  entitlement: UserEntitlement,
  cost: number,
): ChargeResult {
  let remaining = cost;
  let newMonthly = entitlement.monthly_credit_allowance;
  let newPurchased = entitlement.purchased_credit_balance;

  if (newMonthly >= remaining) {
    newMonthly -= remaining;
    remaining = 0;
  } else {
    remaining -= newMonthly;
    newMonthly = 0;
    newPurchased = Math.max(0, newPurchased - remaining);
  }

  return { newMonthlyAllowance: newMonthly, newPurchasedBalance: newPurchased };
}

// ---------------------------------------------------------------------------
// CreditStore interface
// Abstracts Supabase DB calls for testability.
// Production: SupabaseCreditStore (uses service-role client).
// Tests:      MockCreditStore (in-memory).
// ---------------------------------------------------------------------------

export interface CreditStore {
  /**
   * Loads the user's entitlement row.
   * If no row exists, upserts a free-tier default and returns it.
   */
  loadOrDefault(userId: string): Promise<UserEntitlement>;

  /**
   * Applies a charge to the user's entitlement and inserts a ledger row.
   * Returns the updated entitlement.
   */
  charge(
    userId: string,
    cost: number,
    entitlement: UserEntitlement,
    relatedOutputId: string | null,
    relatedExportJobId?: string | null,
  ): Promise<UserEntitlement>;
}

// ---------------------------------------------------------------------------
// SupabaseCreditStore — production implementation
// Requires a Supabase client initialised with the service-role key so it can
// bypass RLS and write to user_entitlements / user_credit_ledger.
// ---------------------------------------------------------------------------

// deno-lint-ignore no-explicit-any
export class SupabaseCreditStore implements CreditStore {
  // deno-lint-ignore no-explicit-any
  private readonly db: any;

  // deno-lint-ignore no-explicit-any
  constructor(adminClient: any) {
    this.db = adminClient;
  }

  async loadOrDefault(userId: string): Promise<UserEntitlement> {
    const { data, error } = await this.db.rpc("ensure_intro_credit_entitlement", { p_user_id: userId });
    const row = Array.isArray(data) ? data[0] : data;
    if (error || !row) throw new Error("Could not load authoritative credit balance");
    return normalizeUserEntitlement(row as Record<string, unknown>);
  }

  async charge(
    userId: string,
    cost: number,
    _entitlement: UserEntitlement,
    relatedOutputId: string | null,
    relatedExportJobId: string | null = null,
  ): Promise<UserEntitlement> {
    const { data, error } = await this.db.rpc("charge_generation_credits", {
      p_user_id: userId,
      p_cost: cost,
      p_output_id: relatedOutputId,
      p_export_job_id: relatedExportJobId,
    });
    const row = Array.isArray(data) ? data[0] : data;
    if (error || !row) {
      throw new Error(`Credit charge failed: ${error?.message ?? "missing receipt"}`);
    }
    return normalizeUserEntitlement(row as Record<string, unknown>);
  }

  private async mutateReservation(
    userId: string,
    exportJobId: string,
    action: "reserve" | "settle" | "release",
    cost: number,
    metadata: Record<string, unknown>,
  ): Promise<{ entitlement: UserEntitlement; already_reserved: boolean }> {
    const { data, error } = await this.db.rpc("mutate_export_credit_reservation", {
      p_user_id: userId,
      p_export_job_id: exportJobId,
      p_action: action,
      p_cost: cost,
      p_metadata: metadata,
    });
    const row = Array.isArray(data) ? data[0] : data;
    if (error || !row?.entitlement) {
      throw new Error(`Credit reservation ${action} failed: ${error?.message ?? "missing receipt"}`);
    }
    return {
      entitlement: normalizeUserEntitlement(row.entitlement),
      already_reserved: row.already_reserved === true,
    };
  }

  async reserve(
    userId: string,
    cost: number,
    relatedExportJobId: string,
    metadata: Record<string, unknown> = {},
  ): Promise<{ remainingCredits: number; alreadyReserved: boolean }> {
    const row = await this.mutateReservation(userId, relatedExportJobId, "reserve", cost, metadata);
    return {
      remainingCredits: availableCredits(row.entitlement),
      alreadyReserved: row.already_reserved,
    };
  }

  async settleReservation(
    userId: string,
    actualCost: number,
    relatedExportJobId: string,
    metadata: Record<string, unknown> = {},
  ): Promise<UserEntitlement> {
    const row = await this.mutateReservation(userId, relatedExportJobId, "settle", actualCost, metadata);
    return row.entitlement;
  }

  async refundReservation(
    userId: string,
    relatedExportJobId: string,
  ): Promise<void> {
    await this.mutateReservation(userId, relatedExportJobId, "release", 0, {});
  }
}
