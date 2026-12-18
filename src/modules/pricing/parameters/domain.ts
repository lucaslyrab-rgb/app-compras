import type { Principal } from "@/modules/identity";
import { AuthorizationError, canManagePricing, canManageProducts, canManageSettings, hasAnyPermission } from "@/modules/identity";
import { add, compare, decimal, PricingValidationError, toDecimal } from "../financial";

export const conversionOrigins = ["PROVISIONAL", "UNIT", "MANUAL"] as const;
export type ConversionOrigin = (typeof conversionOrigins)[number];
export type ProductPricingFilter = "all" | "provisional" | "unit" | "configured" | "packaged";
export type ProductStatusFilter = "active" | "inactive" | "all";

export type PricingSettings = {
  operatingCostPercent: string;
  defaultMarginPercent: string;
  version: number;
  updatedAt: string;
};

export type PricingProduct = {
  id: string;
  erpCode: number;
  name: string;
  catalogUnit: string;
  purchaseFormat: string;
  exclusiveSupplier: boolean;
  /** Seção "Embalados" nas listas operacionais. */
  isPackaged?: boolean;
  /** Caixa com peso que muda de compra para compra: o comprador confirma o peso em Custos. */
  variableBoxWeight?: boolean;
  active: boolean;
  productVersion: number;
  photoKey: string | null;
  photoUpdatedAt: string | null;
  saleUnit: string;
  conversionQuantity: string;
  conversionOrigin: ConversionOrigin;
  beneficiationLossPercent: string;
  specificMarginPercent: string | null;
  version: number;
  updatedAt: string;
};

export class PricingConflictError<T> extends Error {
  constructor(public readonly current: T) {
    super("Os dados foram atualizados em outra sessão.");
    this.name = "PricingConflictError";
  }
}

export class ProductErpConflictError extends Error {
  constructor() {
    super("Já existe um produto com esse código ERP.");
    this.name = "ProductErpConflictError";
  }
}

export function authorizeProductManagement(principal: Principal) {
  if (!canManageProducts(principal))
    throw new AuthorizationError("Acesso restrito ao Gestor");
}

export function authorizePricingManagement(principal: Principal) {
  if (!canManagePricing(principal))
    throw new AuthorizationError("Acesso restrito ao Gestor");
}

export function authorizePricingProductRead(principal: Principal) {
  if (!hasAnyPermission(principal, ["gestor:produtos", "gestor:precificacao"]))
    throw new AuthorizationError("Acesso restrito ao Gestor");
}

export function authorizePricingSettingsRead(principal: Principal) {
  if (!hasAnyPermission(principal, ["gestor:produtos", "gestor:precificacao", "gestor:configuracoes"]))
    throw new AuthorizationError("Acesso restrito ao Gestor");
}

export function authorizePricingSettingsManagement(principal: Principal) {
  if (!canManageSettings(principal))
    throw new AuthorizationError("Acesso restrito ao Gestor");
}

function canonicalInput(input: string, scale: number, label: string) {
  try {
    return toDecimal(decimal(input.trim().replace(",", ".")), scale);
  } catch (error) {
    if (error instanceof PricingValidationError)
      throw new PricingValidationError(`${label} inválido.`);
    throw error;
  }
}

export function validateProductPricing(input: {
  saleUnit: string;
  conversionQuantity: string;
  beneficiationLossPercent: string;
  specificMarginPercent: string | null;
}) {
  const saleUnit = input.saleUnit.trim().toLocaleUpperCase("pt-BR");
  if (!saleUnit || saleUnit.length > 16)
    throw new PricingValidationError("Informe uma unidade de venda válida.");
  const conversionQuantity = canonicalInput(input.conversionQuantity, 6, "Conversão");
  if (compare(decimal(conversionQuantity), decimal(0n)) <= 0)
    throw new PricingValidationError("A conversão deve ser maior que zero.");
  const beneficiationLossPercent = canonicalInput(input.beneficiationLossPercent, 4, "Perda");
  if (
    compare(decimal(beneficiationLossPercent), decimal(0n)) < 0 ||
    compare(decimal(beneficiationLossPercent), decimal("100")) >= 0
  ) throw new PricingValidationError("A perda deve estar entre 0 e 100%.");
  const specificMarginPercent = input.specificMarginPercent === null
    ? null
    : canonicalInput(input.specificMarginPercent, 4, "Margem específica");
  if (
    specificMarginPercent !== null &&
    (compare(decimal(specificMarginPercent), decimal(0n)) < 0 ||
      compare(decimal(specificMarginPercent), decimal("100")) >= 0)
  ) throw new PricingValidationError("A margem específica deve estar entre 0 e 100%.");
  return { saleUnit, conversionQuantity, beneficiationLossPercent, specificMarginPercent };
}

export function validatePricingSettings(input: {
  operatingCostPercent: string;
  defaultMarginPercent: string;
}) {
  const operatingCostPercent = canonicalInput(input.operatingCostPercent, 4, "Custo operacional");
  const defaultMarginPercent = canonicalInput(input.defaultMarginPercent, 4, "Margem padrão");
  const operating = decimal(operatingCostPercent);
  const margin = decimal(defaultMarginPercent);
  if (compare(operating, decimal(0n)) < 0 || compare(margin, decimal(0n)) < 0)
    throw new PricingValidationError("Os percentuais não podem ser negativos.");
  if (compare(add(operating, margin), decimal("100")) >= 0)
    throw new PricingValidationError("Custo operacional e margem devem somar menos de 100%.");
  return { operatingCostPercent, defaultMarginPercent };
}

export function pricingProductStatus(product: PricingProduct): ProductPricingFilter {
  if (product.conversionOrigin === "PROVISIONAL") return "provisional";
  if (product.conversionOrigin === "UNIT") return "unit";
  return "configured";
}

export function filterPricingProducts(
  products: PricingProduct[],
  query: string,
  filter: ProductPricingFilter,
  status: ProductStatusFilter = "all",
) {
  const term = query.trim().toLocaleLowerCase("pt-BR");
  return products.filter((product) =>
    (!term || product.name.toLocaleLowerCase("pt-BR").includes(term) ||
      String(product.erpCode).includes(term) ||
      product.purchaseFormat.toLocaleLowerCase("pt-BR").includes(term)) &&
    (filter === "all" || (filter === "packaged" ? Boolean(product.isPackaged) : pricingProductStatus(product) === filter)) &&
    (status === "all" || product.active === (status === "active")));
}

export const PRODUCTS_PER_PAGE = 20;

export function paginatePricingProducts(products: PricingProduct[], page: number, pageSize = PRODUCTS_PER_PAGE) {
  const pageCount = Math.max(1, Math.ceil(products.length / pageSize));
  const currentPage = Math.min(Math.max(1, page), pageCount);
  const start = (currentPage - 1) * pageSize;
  return { items: products.slice(start, start + pageSize), currentPage, pageCount, start, end: Math.min(start + pageSize, products.length), total: products.length };
}

export function pricingProductMetrics(products: PricingProduct[]) {
  return {
    total: products.length,
    active: products.filter((product) => product.active).length,
    inactive: products.filter((product) => !product.active).length,
    provisional: products.filter((product) => product.conversionOrigin === "PROVISIONAL").length,
    unit: products.filter((product) => product.conversionOrigin === "UNIT").length,
    configured: products.filter((product) => product.conversionOrigin === "MANUAL").length,
  };
}
