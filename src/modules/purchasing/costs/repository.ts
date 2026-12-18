import { database } from "@/db/client";
import { AuthorizationError, type Principal } from "@/modules/identity";
import {
  BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE,
  CycleClosedError,
} from "@/modules/purchasing/allocations/domain";
import {
  canManagePurchaseCosts,
  normalizeKg,
  PurchaseCostConflictError,
  type PurchaseCostState,
  type SavedPurchaseCost,
} from "./domain";

type CostProjectionRow = {
  productId: string;
  exclusiveSupplier: boolean;
  currentCost: string | null;
  costIsUnit: boolean | null;
  purchased: boolean | null;
  version: number | null;
  updatedAt: string | null;
  previousCost: string | null;
  previousCycleDate: string | null;
  purchaseFormat: string;
  saleUnit: string | null;
  variableBoxWeight: boolean;
  boxWeightKg: string | null;
  conversionQuantity: string | null;
  lastBoxWeightKg: string | null;
};

type SavedRow = {
  productId: string;
  cycleDate: string;
  cost: string | null;
  costIsUnit: boolean;
  boxWeightKg: string | null;
  purchased: boolean;
  version: number;
  updatedAt: string;
};

function saved(row: SavedRow): SavedPurchaseCost {
  return {
    ...row,
    boxWeightKg: normalizeKg(row.boxWeightKg),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

/** Só produto comprado em caixa (não KG) e vendido em KG tem peso de caixa. */
export function boxWeightAppliesTo(purchaseFormat: string | null, saleUnit: string | null) {
  const format = (purchaseFormat ?? "").trim().toUpperCase();
  return format !== "" && format !== "KG" && (saleUnit ?? "").trim().toUpperCase() === "KG";
}

/** Regra do peso da caixa de um produto e o peso já gravado no ciclo, para validar o custo antes de gravar. */
export async function readBoxWeightRule(productId: string, cycleDate: string) {
  const [row] = await database().sql<{
    purchaseFormat: string; saleUnit: string | null; variableBoxWeight: boolean; currentBoxWeightKg: string | null;
  }[]>`
    SELECT p.purchase_format AS "purchaseFormat", pp.sale_unit AS "saleUnit",
           p.variable_box_weight AS "variableBoxWeight",
           c.box_weight_kg::text AS "currentBoxWeightKg"
    FROM products p
    LEFT JOIN product_pricing_parameters pp ON pp.product_id = p.id
    LEFT JOIN purchase_cycle_product_costs c
      ON c.product_id = p.id AND c.purchase_cycle_date = ${cycleDate}::date
    WHERE p.id = ${productId}::uuid
  `;
  return {
    boxWeightApplies: row ? boxWeightAppliesTo(row.purchaseFormat, row.saleUnit) : false,
    variableBoxWeight: row?.variableBoxWeight ?? false,
    currentBoxWeightKg: normalizeKg(row?.currentBoxWeightKg),
  };
}

export async function readPurchaseCostStates(
  principal: Principal,
  productIds: string[],
  cycleDate: string,
): Promise<PurchaseCostState[]> {
  if (!canManagePurchaseCosts(principal))
    throw new AuthorizationError("Acesso restrito ao Comprador e Gestor");
  if (!productIds.length) return [];
  const sql = database().sql;
  const rows = await sql<CostProjectionRow[]>`
    SELECT p.id AS "productId", p.exclusive_supplier AS "exclusiveSupplier",
           current_cost.cost::text AS "currentCost",
           current_cost.cost_is_unit AS "costIsUnit", current_cost.purchased,
           current_cost.version, current_cost.updated_at AS "updatedAt",
           previous.cost::text AS "previousCost",
           previous.purchase_cycle_date::text AS "previousCycleDate",
           p.purchase_format AS "purchaseFormat", pp.sale_unit AS "saleUnit",
           p.variable_box_weight AS "variableBoxWeight",
           current_cost.box_weight_kg::text AS "boxWeightKg",
           pp.conversion_quantity::text AS "conversionQuantity",
           last_weight.box_weight_kg::text AS "lastBoxWeightKg"
    FROM products p
    LEFT JOIN product_pricing_parameters pp ON pp.product_id = p.id
    LEFT JOIN LATERAL (
      SELECT box_weight_kg
      FROM purchase_cycle_product_costs weighed
      WHERE weighed.product_id = p.id
        AND weighed.purchase_cycle_date < ${cycleDate}::date
        AND weighed.box_weight_kg IS NOT NULL
      ORDER BY weighed.purchase_cycle_date DESC
      LIMIT 1
    ) last_weight ON true
    LEFT JOIN purchase_cycle_product_costs current_cost
      ON current_cost.product_id = p.id
     AND current_cost.purchase_cycle_date = ${cycleDate}::date
    LEFT JOIN LATERAL (
      SELECT cost, purchase_cycle_date
      FROM purchase_cycle_product_costs historical
      WHERE historical.product_id = p.id
        AND historical.purchase_cycle_date < ${cycleDate}::date
        AND historical.purchased = true
        AND historical.cost IS NOT NULL
      ORDER BY historical.purchase_cycle_date DESC,
               historical.purchased_at DESC NULLS LAST,
               historical.updated_at DESC,
               historical.id DESC
      LIMIT 1
    ) previous ON true
    WHERE p.id IN ${sql(productIds)}
  `;
  return rows.map((row) => ({
    productId: row.productId,
    exclusiveSupplier: row.exclusiveSupplier,
    currentCost: row.currentCost,
    costIsUnit: row.costIsUnit ?? false,
    purchased: row.purchased ?? false,
    version: row.version ?? 0,
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    previousCost: row.previousCost,
    previousCycleDate: row.previousCycleDate,
    boxWeightApplies: boxWeightAppliesTo(row.purchaseFormat, row.saleUnit),
    variableBoxWeight: row.variableBoxWeight,
    boxWeightKg: normalizeKg(row.boxWeightKg),
    defaultBoxWeightKg: normalizeKg(row.conversionQuantity),
    lastBoxWeightKg: normalizeKg(row.lastBoxWeightKg),
  }));
}

export async function persistPurchaseCost(
  principal: Principal,
  input: {
    productId: string;
    cycleDate: string;
    cost: string | null;
    costIsUnit?: boolean;
    boxWeightKg?: string | null;
    purchased: boolean;
    expectedVersion: number;
  },
): Promise<SavedPurchaseCost> {
  if (!canManagePurchaseCosts(principal))
    throw new AuthorizationError("Acesso restrito ao Comprador e Gestor");
  const sql = database().sql;
  return sql.begin(async (transaction) => {
    await transaction`SELECT pg_advisory_xact_lock(${BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE}, hashtext(${input.cycleDate}::text))`;

    const [closure] = await transaction<{ status: string }[]>`
      SELECT status FROM purchase_cycle_buyer_closures WHERE purchase_cycle_date = ${input.cycleDate}::date
    `;
    if (closure && closure.status === "CLOSED") {
      throw new CycleClosedError("O ciclo de compras está fechado. Reabra o ciclo para alterar custos.");
    }

    const rows = await transaction<SavedRow[]>`
      INSERT INTO purchase_cycle_product_costs(
        product_id, purchase_cycle_date, cost, cost_is_unit, box_weight_kg, purchased, purchased_at,
        updated_by, version, created_at, updated_at
      )
      VALUES (
        ${input.productId}, ${input.cycleDate}::date, ${input.cost}, ${input.costIsUnit ?? false},
        ${input.boxWeightKg ?? null}::numeric, ${input.purchased},
        CASE WHEN ${input.purchased} THEN now() ELSE NULL END,
        ${principal.userId}, 1, now(), now()
      )
      ON CONFLICT (product_id, purchase_cycle_date) DO UPDATE
      SET cost = EXCLUDED.cost,
          cost_is_unit = EXCLUDED.cost_is_unit,
          box_weight_kg = EXCLUDED.box_weight_kg,
          purchased = EXCLUDED.purchased,
          purchased_at = CASE
            WHEN EXCLUDED.purchased AND NOT purchase_cycle_product_costs.purchased THEN now()
            WHEN EXCLUDED.purchased THEN purchase_cycle_product_costs.purchased_at
            ELSE NULL
          END,
          updated_by = EXCLUDED.updated_by,
          version = purchase_cycle_product_costs.version + 1,
          updated_at = now()
      WHERE purchase_cycle_product_costs.version = ${input.expectedVersion}
      RETURNING product_id AS "productId",
                purchase_cycle_date::text AS "cycleDate", cost::text,
                cost_is_unit AS "costIsUnit", box_weight_kg::text AS "boxWeightKg",
                purchased, version, updated_at AS "updatedAt"
    `;
    if (rows[0]) {
      // A Destinação herda o peso confirmado aqui, exceto onde o comprador
      // informou um peso diferente para o fornecedor (CYCLE_BOX_WEIGHT).
      const weight = input.boxWeightKg ?? null;
      await transaction`
        UPDATE purchase_cycle_product_allocations a
        SET conversion_factor_kg = COALESCE(
              ${weight}::numeric,
              (SELECT ps.box_weight_kg FROM product_suppliers ps
                WHERE ps.product_id = a.product_id AND ps.supplier_id = a.supplier_id AND ps.active),
              (SELECT round(pp.conversion_quantity, 3) FROM product_pricing_parameters pp
                WHERE pp.product_id = a.product_id)),
            conversion_origin = CASE
              WHEN ${weight}::numeric IS NOT NULL THEN 'PURCHASE_BOX_WEIGHT'
              WHEN EXISTS (SELECT 1 FROM product_suppliers ps
                WHERE ps.product_id = a.product_id AND ps.supplier_id = a.supplier_id
                  AND ps.active AND ps.box_weight_kg IS NOT NULL) THEN 'SUPPLIER_BOX_WEIGHT'
              ELSE (SELECT pp.conversion_origin FROM product_pricing_parameters pp
                WHERE pp.product_id = a.product_id)
            END,
            updated_at = now()
        WHERE a.purchase_cycle_date = ${input.cycleDate}::date
          AND a.product_id = ${input.productId}::uuid
          AND a.conversion_origin IS DISTINCT FROM 'CYCLE_BOX_WEIGHT'
          AND (${weight}::numeric IS NOT NULL OR a.conversion_origin = 'PURCHASE_BOX_WEIGHT')
          AND a.conversion_factor_kg IS DISTINCT FROM ${weight}::numeric
      `;
      return saved(rows[0]);
    }
    const [current] = await transaction<SavedRow[]>`
      SELECT product_id AS "productId",
             purchase_cycle_date::text AS "cycleDate", cost::text,
             cost_is_unit AS "costIsUnit", box_weight_kg::text AS "boxWeightKg",
             purchased, version, updated_at AS "updatedAt"
      FROM purchase_cycle_product_costs
      WHERE product_id = ${input.productId}
        AND purchase_cycle_date = ${input.cycleDate}::date
    `;
    if (!current) throw new Error("Não foi possível salvar o custo.");
    throw new PurchaseCostConflictError(saved(current));
  });
}
