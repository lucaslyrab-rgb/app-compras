import { hasPermission, type Principal } from "@/modules/identity";
import type {
  ConsolidatedData,
  ConsolidatedProduct,
  ConsolidatedStore,
} from "../domain";

export const MAX_COST_CENTS = 9_999_999_999n;

export type CostFilter = "all" | "pending" | "purchased";

/** Peso da caixa no Lançamento de Custos (v1.6). */
export type BoxWeightState = {
  /** Produto comprado em caixa e vendido em kg: só esses têm peso de caixa. */
  boxWeightApplies: boolean;
  /** "Peso variável" no cadastro: o peso precisa ser confirmado antes de marcar como comprado. */
  variableBoxWeight: boolean;
  /** Peso confirmado nesta compra (kg), ou null. */
  boxWeightKg: string | null;
  /** Conversão do cadastro do produto (kg por caixa). */
  defaultBoxWeightKg: string | null;
  /** Peso confirmado na compra anterior do produto. */
  lastBoxWeightKg: string | null;
};

export type PurchaseCostState = BoxWeightState & {
  productId: string;
  exclusiveSupplier: boolean;
  currentCost: string | null;
  costIsUnit: boolean;
  purchased: boolean;
  version: number;
  updatedAt: string | null;
  previousCost: string | null;
  previousCycleDate: string | null;
};

export type PurchaseCostProduct = ConsolidatedProduct & BoxWeightState & {
  exclusiveSupplier: boolean;
  previousCost: string | null;
  previousCycleDate: string | null;
  currentCost: string | null;
  inheritedCost: boolean;
  costIsUnit: boolean;
  purchased: boolean;
  version: number;
  updatedAt: string | null;
};

export type PurchaseCostsData = {
  cycleDate: string;
  cycles: string[];
  stores: ConsolidatedStore[];
  products: PurchaseCostProduct[];
  loadedAt: string;
};

export type SavedPurchaseCost = {
  productId: string;
  cycleDate: string;
  cost: string | null;
  costIsUnit: boolean;
  boxWeightKg: string | null;
  purchased: boolean;
  version: number;
  updatedAt: string;
};

export class PurchaseCostConflictError extends Error {
  constructor(public readonly current: SavedPurchaseCost) {
    super("O custo foi atualizado em outra sessão.");
    this.name = "PurchaseCostConflictError";
  }
}

export class PurchaseCostValidationError extends Error {
  override name = "PurchaseCostValidationError";
}

export function canManagePurchaseCosts(principal: Principal) {
  return hasPermission(principal, "compras:custos");
}

function costCents(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
}

export function parseCostInput(input: string | null | undefined) {
  const raw = (input ?? "")
    .trim()
    .replace(/^R\$\s*/i, "")
    .replace(/[\s\u00a0]/g, "");
  if (!raw) return null;
  if (!/^[0-9.,]+$/.test(raw))
    throw new PurchaseCostValidationError("Informe um custo válido.");

  const comma = raw.lastIndexOf(",");
  const dot = raw.lastIndexOf(".");
  const decimalAt = Math.max(comma, dot);
  let whole = raw;
  let fraction = "";
  if (decimalAt >= 0) {
    whole = raw.slice(0, decimalAt);
    fraction = raw.slice(decimalAt + 1);
  }
  whole = whole.replace(/[.,]/g, "");
  if (!whole) whole = "0";
  if (!/^\d+$/.test(whole) || !/^\d{0,2}$/.test(fraction))
    throw new PurchaseCostValidationError(
      "Use no máximo duas casas decimais.",
    );
  const canonical = `${BigInt(whole)}.${fraction.padEnd(2, "0")}`;
  const cents = costCents(canonical);
  if (cents <= 0n)
    throw new PurchaseCostValidationError("O custo deve ser maior que zero.");
  if (cents > MAX_COST_CENTS)
    throw new PurchaseCostValidationError("O custo informado é muito alto.");
  return canonical;
}

export function formatCostInput(cost: string | null) {
  if (!cost) return "";
  const [whole, fraction = ""] = cost.split(".");
  return `${BigInt(whole)},${fraction.padEnd(2, "0").slice(0, 2)}`;
}

export function formatCurrency(cost: string | null) {
  if (!cost) return "—";
  const [whole, fraction = ""] = cost.split(".");
  const grouped = BigInt(whole)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `R$ ${grouped},${fraction.padEnd(2, "0").slice(0, 2)}`;
}

export function isCostChanged(
  previousCost: string | null,
  currentInput: string,
) {
  if (!previousCost) return false;
  try {
    return parseCostInput(currentInput) !== previousCost;
  } catch {
    return false;
  }
}

export function validatePurchaseCost(costInput: string, purchased: boolean) {
  const cost = parseCostInput(costInput);
  if (purchased && !cost)
    throw new PurchaseCostValidationError(
      "Informe o custo antes de marcar como comprado.",
    );
  return cost;
}

/** Texto do peso em kg sem zeros à direita ("18.500" → "18.5"). */
export function normalizeKg(value: string | number | null | undefined) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? String(Math.round(n * 1000) / 1000) : null;
}

/** Peso digitado ("18", "18,5", "12.25 kg"); vazio = não informado. */
export function parseBoxWeightKg(input: string | null | undefined) {
  const cleaned = (input ?? "").trim().replace(/\s*kg$/i, "").replace(",", ".");
  if (!cleaned) return null;
  if (!/^\d+(\.\d{1,3})?$/.test(cleaned))
    throw new PurchaseCostValidationError("Informe o peso da caixa em kg, por exemplo 18 ou 12,5.");
  const value = Number(cleaned);
  if (!(value > 0) || value > 9999)
    throw new PurchaseCostValidationError("O peso da caixa deve ser maior que zero e até 9.999 kg.");
  return normalizeKg(value);
}

/**
 * Peso da caixa a gravar com o custo. Produto de peso variável só pode ser
 * marcado como comprado com o peso confirmado, para a Precificação não usar
 * a conversão do cadastro por engano.
 */
export function validateBoxWeight(
  boxWeightInput: string | null | undefined,
  purchased: boolean,
  rule: { boxWeightApplies: boolean; variableBoxWeight: boolean },
) {
  if (!rule.boxWeightApplies) return null;
  const kg = parseBoxWeightKg(boxWeightInput);
  if (purchased && rule.variableBoxWeight && !kg)
    throw new PurchaseCostValidationError(
      "Confirme o peso da caixa antes de marcar como comprado: este produto tem peso variável.",
    );
  return kg;
}

/** Produto de peso variável que já tem custo, mas ainda está sem o peso confirmado. */
export function needsBoxWeightConfirmation(product: Pick<PurchaseCostProduct, "boxWeightApplies" | "variableBoxWeight" | "boxWeightKg">) {
  return product.boxWeightApplies && product.variableBoxWeight && !product.boxWeightKg;
}

export function buildPurchaseCostProducts(
  consolidated: ConsolidatedData,
  states: PurchaseCostState[],
): PurchaseCostProduct[] {
  const byProduct = new Map(states.map((state) => [state.productId, state]));
  return consolidated.products
    .filter((product) => Number(product.total) > 0)
    .map((product) => {
      const state = byProduct.get(product.id);
      const inheritedCost = !state?.currentCost && !state?.version;
      return {
        ...product,
        exclusiveSupplier: state?.exclusiveSupplier ?? false,
        previousCost: state?.previousCost ?? null,
        previousCycleDate: state?.previousCycleDate ?? null,
        currentCost: inheritedCost
          ? (state?.previousCost ?? null)
          : (state?.currentCost ?? null),
        inheritedCost,
        costIsUnit: state?.costIsUnit ?? false,
        purchased: state?.purchased ?? false,
        version: state?.version ?? 0,
        updatedAt: state?.updatedAt ?? null,
        boxWeightApplies: state?.boxWeightApplies ?? false,
        variableBoxWeight: state?.variableBoxWeight ?? false,
        // O peso não é herdado da compra anterior: precisa ser confirmado nesta.
        boxWeightKg: state?.boxWeightKg ?? null,
        defaultBoxWeightKg: state?.defaultBoxWeightKg ?? null,
        lastBoxWeightKg: state?.lastBoxWeightKg ?? null,
      };
    });
}

export function filterPurchaseCostProducts(
  products: PurchaseCostProduct[],
  query: string,
  filter: CostFilter,
) {
  const term = query.trim().toLocaleLowerCase("pt-BR");
  return products.filter(
    (product) =>
      (!term ||
        product.name.toLocaleLowerCase("pt-BR").includes(term) ||
        String(product.erpCode).includes(term)) &&
      (filter === "all" ||
        (filter === "purchased" ? product.purchased : !product.purchased)),
  );
}

export function storeQuantity(
  product: ConsolidatedProduct,
  store: ConsolidatedStore,
) {
  return product.stores[store.id]?.quantity ?? null;
}
