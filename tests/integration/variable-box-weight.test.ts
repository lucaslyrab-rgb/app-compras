import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { database } from "../../src/db/client";
import { runMigrations } from "../../scripts/migration-runner.mjs";
import type { Principal } from "../../src/modules/identity";
import {
  persistPurchaseCost,
  readBoxWeightRule,
  readPurchaseCostStates,
} from "../../src/modules/purchasing/costs/repository";
import {
  readBuyerAllocationWorkspace,
  saveSupplierAllocations,
  setCycleBoxWeight,
} from "../../src/modules/purchasing/allocations/repository";
import { loadPricingAnalysis, reviewPricingProduct } from "../../src/modules/pricing/analysis/service";
import { listPricingProducts, saveProductPricing } from "../../src/modules/pricing/parameters/service";

const integration = process.env.DATABASE_URL ? describe : describe.skip;

integration("Peso variável da caixa confirmado nos custos (0030)", () => {
  const testDbName = `test_db_variable_weight_${Date.now()}`;
  const originalUrl = process.env.DATABASE_URL!;
  let adminClient: postgres.Sql;
  let db: postgres.Sql;

  const cycleDate = "2026-11-30";
  const pricingNow = new Date("2026-11-30T15:00:00-03:00");
  const buyer: Principal = {
    userId: "92000000-0000-0000-0000-000000000001",
    role: "COMPRADOR",
    storeId: null,
    permissions: ["compras:destinacao", "compras:custos", "compras:fornecedores"],
  };
  const manager: Principal = {
    userId: "92000000-0000-0000-0000-000000000002",
    role: "GESTOR",
    storeId: null,
    permissions: ["gestor:precificacao", "gestor:produtos"],
  };
  let ponta: string;
  let santa: string;
  let goiaba: string;
  let maca: string;
  let vale: string;
  let bomPreco: string;

  const factors = async (supplierId: string) =>
    db<{ factor: string; origin: string | null }[]>`
      SELECT conversion_factor_kg::float8::text AS factor, conversion_origin AS origin
      FROM purchase_cycle_product_allocations
      WHERE purchase_cycle_date = ${cycleDate}::date AND product_id = ${goiaba}::uuid AND supplier_id = ${supplierId}::uuid
      ORDER BY store_id
    `;
  const costVersion = async (productId: string) => {
    const [row] = await db<{ version: number }[]>`
      SELECT version FROM purchase_cycle_product_costs WHERE product_id = ${productId}::uuid AND purchase_cycle_date = ${cycleDate}::date
    `;
    return row?.version ?? 0;
  };

  beforeAll(async () => {
    adminClient = postgres(originalUrl, { max: 1 });
    await adminClient.unsafe(`CREATE DATABASE "${testDbName}"`);
    const url = new URL(originalUrl);
    url.pathname = `/${testDbName}`;
    await runMigrations({ databaseUrl: url.toString(), migrationsDirectory: path.resolve("migrations") });
    db = postgres(url.toString(), { max: 5 });
    process.env.DATABASE_URL = url.toString();

    const stores = await db<{ id: string; slug: string }[]>`SELECT id, slug FROM stores WHERE active`;
    ponta = stores.find((s) => s.slug === "ponta-da-fruta")!.id;
    santa = stores.find((s) => s.slug === "santa-monica")!.id;
    await db`
      INSERT INTO users (id, name, email, password_hash, role, store_id, permissions, active)
      VALUES (${buyer.userId}, 'Comprador VW', 'comprador.vw@multishow.local', '$scrypt$x', 'COMPRADOR', NULL,
        ARRAY['compras:destinacao','compras:custos','compras:fornecedores']::text[], true),
        (${manager.userId}, 'Gestor VW', 'gestor.vw@multishow.local', '$scrypt$x', 'GESTOR', NULL,
        ARRAY['gestor:precificacao','gestor:produtos']::text[], true)
    `;
    // O nome começa com GOIABA: a migração 0030 marca como peso variável.
    [{ id: goiaba }] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9601, 'GOIABA VERMELHA VW', 'CX', 'KG', 25, true) RETURNING id
    `;
    [{ id: maca }] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9602, 'MACA FUJI VW', 'CX', 'KG', 25, true) RETURNING id
    `;
    await db`UPDATE products SET variable_box_weight = true WHERE id = ${goiaba}::uuid`;
    await db`
      INSERT INTO product_pricing_parameters (product_id, sale_unit, conversion_quantity, conversion_origin, beneficiation_loss_percent)
      VALUES (${goiaba}, 'KG', 20, 'MANUAL', 0), (${maca}, 'KG', 18, 'MANUAL', 0)
      ON CONFLICT (product_id) DO UPDATE SET sale_unit = EXCLUDED.sale_unit, conversion_quantity = EXCLUDED.conversion_quantity
    `;
    [{ id: vale }] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, trade_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Frutas do Vale VW Ltda', 'Frutas do Vale VW', '66666666000266', 'CNPJ', 'STANDARD', true) RETURNING id
    `;
    [{ id: bomPreco }] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, trade_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Bom Preco VW Ltda', 'Bom Preco VW', '77777777000277', 'CNPJ', 'STANDARD', true) RETURNING id
    `;
    await db`
      INSERT INTO product_suppliers (product_id, supplier_id, is_primary, is_exclusive, active, box_weight_kg)
      VALUES (${goiaba}, ${vale}, true, false, true, 22), (${goiaba}, ${bomPreco}, false, false, true, NULL)
    `;
    for (const storeId of [ponta, santa]) {
      const [order] = await db<{ id: string }[]>`
        INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
        VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${storeId}::uuid, 1, now(), ${buyer.userId}::uuid)
        RETURNING id
      `;
      await db`
        INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
        VALUES (${order.id}::uuid, ${goiaba}::uuid, 0, 2, 9601, 'GOIABA VERMELHA VW', 'CX'),
               (${order.id}::uuid, ${maca}::uuid, 0, 1, 9602, 'MACA FUJI VW', 'CX')
      `;
    }
  });

  afterAll(async () => {
    try {
      await database().sql.end({ timeout: 5 });
    } catch {}
    process.env.DATABASE_URL = originalUrl;
    if (db) await db.end({ timeout: 5 });
    if (adminClient) {
      await adminClient.unsafe(`DROP DATABASE IF EXISTS "${testDbName}" WITH (FORCE)`);
      await adminClient.end({ timeout: 5 });
    }
  });

  it("a migração cria a marcação e o peso por compra, com limites", async () => {
    await expect(db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, box_weight_kg, purchased, updated_by)
      VALUES (${cycleDate}::date, ${maca}::uuid, 10, 0, false, ${buyer.userId}::uuid)
    `).rejects.toThrow(/box_weight_check/);
    expect(await readBoxWeightRule(goiaba, cycleDate)).toEqual({
      boxWeightApplies: true, variableBoxWeight: true, currentBoxWeightKg: null,
    });
    expect(await readBoxWeightRule(maca, cycleDate)).toMatchObject({ boxWeightApplies: true, variableBoxWeight: false });
  });

  it("o cadastro do produto liga e desliga o peso variável", async () => {
    const products = await listPricingProducts(manager);
    const current = products.find((p) => p.id === maca)!;
    expect(current.variableBoxWeight).toBe(false);
    const saved = await saveProductPricing(manager, {
      productId: maca,
      erpCode: current.erpCode,
      name: current.name,
      catalogUnit: current.catalogUnit,
      purchaseFormat: current.purchaseFormat,
      exclusiveSupplier: current.exclusiveSupplier,
      variableBoxWeight: true,
      saleUnit: current.saleUnit,
      conversionQuantity: current.conversionQuantity,
      beneficiationLossPercent: current.beneficiationLossPercent,
      specificMarginPercent: current.specificMarginPercent,
      expectedVersion: current.version,
      expectedProductVersion: current.productVersion,
      confirmedFormatConversion: false,
    });
    expect(saved.variableBoxWeight).toBe(true);
    // Sem enviar o campo, a marcação fica como está.
    const kept = await saveProductPricing(manager, {
      productId: maca,
      erpCode: saved.erpCode,
      name: saved.name,
      catalogUnit: saved.catalogUnit,
      purchaseFormat: saved.purchaseFormat,
      exclusiveSupplier: saved.exclusiveSupplier,
      saleUnit: saved.saleUnit,
      conversionQuantity: saved.conversionQuantity,
      beneficiationLossPercent: "5",
      specificMarginPercent: saved.specificMarginPercent,
      expectedVersion: saved.version,
      expectedProductVersion: saved.productVersion,
      confirmedFormatConversion: false,
    });
    expect(kept.variableBoxWeight).toBe(true);
  });

  it("a destinação feita antes dos custos recebe o peso confirmado depois, exceto o ajuste do fornecedor", async () => {
    // Direto no repositório: comprado sem peso (caso de produto que ainda não era variável).
    await persistPurchaseCost(buyer, { productId: goiaba, cycleDate, cost: "90.00", purchased: true, expectedVersion: 0 });
    await saveSupplierAllocations(buyer, {
      cycleDate,
      supplierId: vale,
      allocations: [{ productId: goiaba, stores: [{ storeId: ponta, destinedQuantity: "1.00" }] }],
    });
    // Sem peso nos custos: padrão do fornecedor.
    expect(await factors(vale)).toEqual([{ factor: "22", origin: "SUPPLIER_BOX_WEIGHT" }]);

    await persistPurchaseCost(buyer, {
      productId: goiaba, cycleDate, cost: "90.00", boxWeightKg: "16.5", purchased: true, expectedVersion: await costVersion(goiaba),
    });
    expect(await factors(vale)).toEqual([{ factor: "16.5", origin: "PURCHASE_BOX_WEIGHT" }]);

    const ws = await readBuyerAllocationWorkspace(buyer, cycleDate, vale, ponta);
    expect(ws.destinationData!.products.find((p) => p.productId === goiaba)!.boxWeight).toMatchObject({
      kg: "16.5", source: "PURCHASE", defaultKg: "16.5", defaultSource: "PURCHASE",
    });

    // Destinação nova de outro fornecedor já nasce com o peso dos custos.
    await saveSupplierAllocations(buyer, {
      cycleDate,
      supplierId: bomPreco,
      allocations: [{ productId: goiaba, stores: [{ storeId: santa, destinedQuantity: "1.00" }] }],
    });
    expect(await factors(bomPreco)).toEqual([{ factor: "16.5", origin: "PURCHASE_BOX_WEIGHT" }]);

    // O fornecedor mandou caixa diferente: o ajuste na Destinação continua valendo.
    await setCycleBoxWeight(buyer, { cycleDate, supplierId: bomPreco, productId: goiaba, weightKg: "15" });
    await persistPurchaseCost(buyer, {
      productId: goiaba, cycleDate, cost: "90.00", boxWeightKg: "17", purchased: true, expectedVersion: await costVersion(goiaba),
    });
    expect(await factors(bomPreco)).toEqual([{ factor: "15", origin: "CYCLE_BOX_WEIGHT" }]);
    expect(await factors(vale)).toEqual([{ factor: "17", origin: "PURCHASE_BOX_WEIGHT" }]);
  });

  it("a tela de custos mostra o peso confirmado, o do cadastro e o da compra anterior", async () => {
    const [state] = await readPurchaseCostStates(buyer, [goiaba], cycleDate);
    expect(state).toMatchObject({
      boxWeightApplies: true,
      variableBoxWeight: true,
      boxWeightKg: "17",
      defaultBoxWeightKg: "20",
      lastBoxWeightKg: null,
    });
    const [next] = await readPurchaseCostStates(buyer, [goiaba], "2026-12-01");
    expect(next).toMatchObject({ boxWeightKg: null, lastBoxWeightKg: "17" });
  });

  it("a precificação divide o custo pelo peso da compra e pede revisão quando o peso muda", async () => {
    const analysis = await loadPricingAnalysis(manager, goiaba, pricingNow);
    expect(Number(analysis!.conversionQuantity)).toBe(17);
    expect(Number(analysis!.purchaseBoxWeightKg)).toBe(17);
    expect(Number(analysis!.registeredConversionQuantity)).toBe(20);
    // 90,00 ÷ 17 kg
    expect(Number(analysis!.calculation!.grossUnitCost)).toBeCloseTo(90 / 17, 4);

    const review = await reviewPricingProduct(manager, {
      productId: goiaba, expectedFingerprint: analysis!.fingerprint!, decidedPrice: analysis!.calculation!.suggestedPrice,
    }, pricingNow);
    const [stored] = await db<{ conversion: string }[]>`
      SELECT conversion_quantity::float8::text AS conversion FROM pricing_reviews WHERE id = ${review.id}::uuid
    `;
    expect(stored.conversion).toBe("17");
    expect((await loadPricingAnalysis(manager, goiaba, pricingNow))?.status).toBe("REVIEWED");

    await persistPurchaseCost(buyer, {
      productId: goiaba, cycleDate, cost: "90.00", boxWeightKg: "19", purchased: true, expectedVersion: await costVersion(goiaba),
    });
    const changed = await loadPricingAnalysis(manager, goiaba, pricingNow);
    expect(Number(changed?.conversionQuantity)).toBe(19);
    expect(changed?.status).not.toBe("REVIEWED");
  });

  it("produto sem peso na compra segue a conversão do cadastro", async () => {
    await persistPurchaseCost(buyer, { productId: maca, cycleDate, cost: "72.00", purchased: true, expectedVersion: await costVersion(maca) });
    const analysis = await loadPricingAnalysis(manager, maca, pricingNow);
    expect(analysis).toMatchObject({ conversionQuantity: "18.000000", purchaseBoxWeightKg: null });
  });
});
