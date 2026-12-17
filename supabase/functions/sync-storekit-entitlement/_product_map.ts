// =============================================================================
// _product_map.ts — Centralized App Store product → entitlement mapping
//
// This is the SINGLE SOURCE OF TRUTH for product IDs and what they grant.
// Do NOT scatter product ID logic across multiple Edge Functions.
//
// Keep in sync with:
//   iOS: StoreKitProductIDs.swift
//   iOS: StoreKitProductIDs.swift
//
// Adding a new product:
//   1. Add the product ID to the map below.
//   2. Add a consumable credit amount.
//   3. Update StoreKitProductIDs.swift on iOS.
// =============================================================================

// ---------------------------------------------------------------------------
// Consumable (credit pack) product grant
// ---------------------------------------------------------------------------

export interface ConsumableGrant {
  type: "consumable";
  /** Credits to add atomically to user_entitlements.purchased_credit_balance */
  creditAmount: number;
}

export type ProductGrant = ConsumableGrant;

// ---------------------------------------------------------------------------
// Product map
// ---------------------------------------------------------------------------

export const PRODUCT_MAP: Record<string, ProductGrant> = {
  // Consumable credit packs (amounts mirror StoreKitProductIDs.creditAmount)
  "cathedralos.credits.small": {
    type: "consumable",
    creditAmount: 20,
  },
  "cathedralos.credits.medium": {
    type: "consumable",
    creditAmount: 60,
  },
  "cathedralos.credits.large": {
    type: "consumable",
    creditAmount: 150,
  },
  "cathedralos.credits.xlarge": {
    type: "consumable",
    creditAmount: 400,
  },
};

// ---------------------------------------------------------------------------
// Lookup helpers
// ---------------------------------------------------------------------------

/** Returns the grant for a product ID, or null if unknown. */
export function getProductGrant(productId: string): ProductGrant | null {
  return PRODUCT_MAP[productId] ?? null;
}

/** Returns true if the product ID is a known consumable credit pack. */
export function isConsumableProduct(productId: string): boolean {
  const grant = PRODUCT_MAP[productId];
  return grant?.type === "consumable";
}

/** All known product IDs. */
export const ALL_PRODUCT_IDS = Object.keys(PRODUCT_MAP);

/** All known consumable product IDs. */
export const CONSUMABLE_PRODUCT_IDS = ALL_PRODUCT_IDS.filter(
  (id) => PRODUCT_MAP[id].type === "consumable",
);
