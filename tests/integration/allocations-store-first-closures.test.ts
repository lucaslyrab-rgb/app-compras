import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../scripts/migration-runner.mjs";
import {
  closeBuyerCycle,
  closeStoreCycle,
  concludeSupplierStoreReview,
  getSupplierEligibleProductIds,
  readBuyerAllocationWorkspace,
  reopenStoreCycle,
  revertProductSupplierDecision,
  resolveParticipatingStores,
  saveSupplierAllocations,
  setProductSupplierDecision,
} from "../../src/modules/purchasing/allocations/repository";
import {
  AllocationDestinationConflictError,
  AllocationValidationError,
  BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE,
  CycleClosedError,
  ExclusivityViolationError,
  type CloseStoreCycleInput,
} from "../../src/modules/purchasing/allocations/domain";
import { persistPurchaseCost } from "../../src/modules/purchasing/costs/repository";
import type { Principal } from "../../src/modules/identity";

const integration = process.env.DATABASE_URL ? describe : describe.skip;

integration("Fase 3: Testes de Integração — Experiência Operacional Store-First e Fechamentos", () => {
  const stamp = Date.now();
  const testDbName = `test_db_store_first_${stamp}`;
  let baseDatabaseUrl: string;
  let testDatabaseUrl: string;
  let adminClient: postgres.Sql;
  let db: postgres.Sql;

  const buyerPrincipal: Principal = {
    userId: "00000000-0000-0000-0000-000000000001",
    role: "COMPRADOR",
    storeId: null,
    permissions: ["compras:destinacao", "compras:custos", "compras:consolidado", "compras:fornecedores"],
  };

  beforeAll(async () => {
    baseDatabaseUrl = process.env.DATABASE_URL!;
    adminClient = postgres(baseDatabaseUrl, { max: 1 });
    await adminClient.unsafe(`CREATE DATABASE "${testDbName}"`);

    const url = new URL(baseDatabaseUrl);
    url.pathname = `/${testDbName}`;
    testDatabaseUrl = url.toString();

    // Roda todas as migrations de 0001 a 0016
    await runMigrations({
      databaseUrl: testDatabaseUrl,
      migrationsDirectory: path.resolve("migrations"),
    });

    db = postgres(testDatabaseUrl, { max: 5 });
    process.env.DATABASE_URL = testDatabaseUrl;

    // As lojas são criadas pela migration no dia em que o teste roda, e a
    // participação no ciclo considera lojas criadas até a data do ciclo. Sem
    // isto, cenários com datas fixas passavam a falhar quando o calendário
    // ultrapassava a data do cenário.
    await db`UPDATE stores SET created_at = '2024-12-01T10:00:00Z'::timestamptz`;

    // Usuário comprador para constraints de auditoria
    await db`
      INSERT INTO users (id, name, email, password_hash, role, active, permissions)
      VALUES (
        ${buyerPrincipal.userId}::uuid,
        'Comprador Teste',
        'buyer@test.com',
        'hash123',
        'COMPRADOR',
        true,
        ARRAY['compras:destinacao', 'compras:custos', 'compras:fornecedores']::text[]
      )
      ON CONFLICT (id) DO NOTHING
    `;
  });

  afterAll(async () => {
    if (db) await db.end();
    if (adminClient) {
      await adminClient.unsafe(`DROP DATABASE IF EXISTS "${testDbName}" WITH (FORCE)`);
      await adminClient.end();
    }
    process.env.DATABASE_URL = baseDatabaseUrl;
  });

  async function closeStoreWithPreview(
    principal: Principal,
    cycle: string,
    storeId: string,
    override?: Partial<CloseStoreCycleInput>,
  ) {
    const ws = await readBuyerAllocationWorkspace(principal, cycle, null, storeId);
    const sc = ws.storeClosures[storeId];
    if (!sc) {
      throw new Error(`Loja ${storeId} não consta como participante do ciclo ${cycle} no cenário de teste.`);
    }
    return await closeStoreCycle(principal, {
      cycleDate: cycle,
      storeId,
      expectedOrderId: override?.expectedOrderId !== undefined ? override.expectedOrderId : sc.previewOrderId,
      expectedOrderRevision: override?.expectedOrderRevision !== undefined ? override.expectedOrderRevision : sc.previewOrderRevision,
      expectedAllocationsHash: override?.expectedAllocationsHash !== undefined ? override.expectedAllocationsHash : sc.previewAllocationsHash,
      expectedCostsHash: override?.expectedCostsHash !== undefined ? override.expectedCostsHash : sc.previewCostsHash,
      // Cenários antigos confirmam os cortes de produtos comprados que foram só para
      // outras lojas; a regra de 04/11/2026 tem teste próprio abaixo.
      confirmPurchasedZeroCuts: override?.confirmPurchasedZeroCuts ?? true,
    });
  }

  /**
   * Identidade verificável de uma conexão/backend PostgreSQL pertencente a um cenário de teste.
   * A tupla (pid, backendStart) impede efeitos colaterais de reutilização de PID pelo SO.
   */
  interface TargetBackendIdentity {
    pid: number;
    backendStart: string; // timestamptz string de backend_start em pg_stat_activity
    label?: string;
  }

  interface CleanupTestGatesOptions {
    gateClient: postgres.Sql | null;
    db: postgres.Sql;
    promises?: Promise<unknown>[];
    targetBackends?: TargetBackendIdentity[];
    triggers?: { name: string; table: string }[];
    functions?: string[];
    timeoutMs?: number;
  }

  async function captureBackendIdentity(
    dbClient: postgres.Sql,
    pid: number | null | undefined,
    label?: string,
  ): Promise<TargetBackendIdentity | null> {
    if (!pid) return null;
    try {
      const rows = await dbClient<{ pid: number; backend_start: string }[]>`
        SELECT pid, backend_start::text as backend_start
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid = ${pid}
        LIMIT 1
      `;
      if (rows.length > 0) {
        return {
          pid: rows[0].pid,
          backendStart: rows[0].backend_start,
          label,
        };
      }
    } catch (err) {
      console.warn(`[captureBackendIdentity] Erro ao capturar identidade do PID ${pid}:`, err);
    }
    return null;
  }

  async function getClientBackendIdentity(
    client: postgres.Sql,
    label?: string,
  ): Promise<TargetBackendIdentity | null> {
    try {
      const [row] = await client<{ pid: number; backend_start: string }[]>`
        SELECT pg_backend_pid() as pid, backend_start::text as backend_start
        FROM pg_stat_activity
        WHERE pid = pg_backend_pid()
      `;
      if (row) {
        return { pid: row.pid, backendStart: row.backend_start, label };
      }
    } catch (err) {
      console.warn(`[getClientBackendIdentity] Erro ao capturar identidade do client:`, err);
    }
    return null;
  }

  function addTargetBackend(list: TargetBackendIdentity[], identity: TargetBackendIdentity | null) {
    if (!identity) return;
    if (!list.some((b) => b.pid === identity.pid && b.backendStart === identity.backendStart)) {
      list.push(identity);
    }
  }

  /**
   * Rotina padronizada de limpeza segura para testes concorrentes com gates transacionais.
   * Ordem estrita de recursos:
   * 1. Libera imediatamente os advisory locks do gateClient para desobstruir qualquer transação pausada.
   * 2. Drena e consome todas as promessas concorrentes (evitando unhandled rejections).
   * 3. Fallback restrito: cancelamento/terminação EXCLUSIVAMENTE para conexões comprovadamente do cenário
   *    (pid + backend_start verificados no pg_stat_activity), sem qualquer predicado textual amplo.
   * 4. Remove triggers e funções temporárias (agora que nenhuma transação retém locks nas tabelas).
   */
  async function cleanupTestGates(options: CleanupTestGatesOptions) {
    const {
      gateClient,
      db,
      promises = [],
      targetBackends = [],
      triggers = [],
      functions = [],
      timeoutMs = 4000,
    } = options;

    // 1. SEMPRE liberar todos os advisory locks no gateClient primeiro
    if (gateClient) {
      try {
        await Promise.race([
          gateClient.unsafe("SELECT pg_advisory_unlock_all()"),
          new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout releasing gates")), 2000)),
        ]);
      } catch (gateErr) {
        console.warn("[cleanupTestGates] Aviso ao liberar advisory locks no gateClient:", gateErr);
      }
    }

    // 2. Drenar e consumir todas as promessas concorrentes em andamento
    if (promises.length > 0) {
      let promisesSettled = false;
      try {
        await Promise.race([
          Promise.allSettled(promises),
          new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout settling test promises")), timeoutMs)),
        ]);
        promisesSettled = true;
      } catch {
        promisesSettled = false;
      }

      if (!promisesSettled) {
        // Fallback emergencial: NUNCA usar predicado textual amplo sobre pg_stat_activity.
        // Limitar estritamente aos backends registrados que comprovadamente pertençam ao cenário atual.
        if (!targetBackends || targetBackends.length === 0) {
          console.warn(
            `[cleanupTestGates] Timeout ao aguardar liquidação de promessas (${timeoutMs}ms), mas nenhuma conexão/backend alvo foi registrada para este cenário. Nenhum backend será cancelado ou terminado para preservar o isolamento do banco.`
          );
        } else {
          let controlPid: number | null = null;
          try {
            const [ctrl] = await db<{ pid: number }[]>`SELECT pg_backend_pid() as pid`;
            controlPid = ctrl?.pid ?? null;
          } catch {
            // tolerante
          }

          let gatePid: number | null = null;
          if (gateClient) {
            try {
              const [g] = await gateClient<{ pid: number }[]>`SELECT pg_backend_pid() as pid`;
              gatePid = g?.pid ?? null;
            } catch {
              // tolerante
            }
          }

          for (const target of targetBackends) {
            if (!target.pid || target.pid === controlPid || target.pid === gatePid) continue;

            try {
              // Valida se o backend ainda existe e corresponde exatamente à identidade registrada (pid + backend_start)
              const [activeRow] = await db<{ pid: number; backend_start: string; state: string }[]>`
                SELECT pid, backend_start::text as backend_start, state
                FROM pg_stat_activity
                WHERE datname = current_database()
                  AND pid = ${target.pid}
                  AND backend_start::text = ${target.backendStart}
                LIMIT 1
              `;

              if (!activeRow) {
                // Sessão já finalizada ou PID reaproveitado por outro processo -> não tocar!
                continue;
              }

              // 1ª tentativa: pg_cancel_backend com timeout limitado
              try {
                await Promise.race([
                  db`SELECT pg_cancel_backend(${target.pid})`,
                  new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout cancel")), 1000)),
                ]);
              } catch (cancelErr) {
                console.warn(`[cleanupTestGates] Aviso ao tentar pg_cancel_backend no PID ${target.pid}:`, cancelErr);
              }

              // Breve pausa para dar oportunidade ao backend de encerrar
              await new Promise((r) => setTimeout(r, 150));

              // Verifica se ainda persiste ativo com a mesma identidade
              const [stillActive] = await db<{ pid: number }[]>`
                SELECT pid
                FROM pg_stat_activity
                WHERE datname = current_database()
                  AND pid = ${target.pid}
                  AND backend_start::text = ${target.backendStart}
                  AND state = 'active'
                LIMIT 1
              `;

              // 2ª tentativa se persistir ativo: pg_terminate_backend com timeout limitado
              if (stillActive) {
                try {
                  await Promise.race([
                    db`SELECT pg_terminate_backend(${target.pid})`,
                    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout terminate")), 1000)),
                  ]);
                } catch (termErr) {
                  console.warn(`[cleanupTestGates] Aviso ao tentar pg_terminate_backend no PID ${target.pid}:`, termErr);
                }
              }
            } catch (targetErr) {
              console.warn(
                `[cleanupTestGates] Erro ao validar/encerrar backend ${target.pid} (${target.label}):`,
                targetErr
              );
            }
          }

          // Drena promessas residuais após término controlado dos backends do cenário
          try {
            await Promise.race([
              Promise.allSettled(promises),
              new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout final settling")), 1000)),
            ]);
          } catch {
            // tolerante
          }
        }
      }
    }

    // 3. Remover os triggers e funções com timeout explícito
    for (const trg of triggers) {
      try {
        await Promise.race([
          db.unsafe(`DROP TRIGGER IF EXISTS ${trg.name} ON ${trg.table} CASCADE`),
          new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout drop trigger ${trg.name}`)), 2000)),
        ]);
      } catch (dropTrgErr) {
        console.warn(`[cleanupTestGates] Aviso ao remover trigger ${trg.name}:`, dropTrgErr);
      }
    }

    for (const fn of functions) {
      try {
        await Promise.race([
          db.unsafe(`DROP FUNCTION IF EXISTS ${fn} CASCADE`),
          new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout drop function ${fn}`)), 2000)),
        ]);
      } catch (dropFnErr) {
        console.warn(`[cleanupTestGates] Aviso ao remover function ${fn}:`, dropFnErr);
      }
    }
  }

  it("1 e 2. CENÁRIO REAL DA AUDITORIA CODEX: Banana Prata em Ponta da Fruta + Cortes em Balneário e Santa Mônica", async () => {
    const cycleDate = "2026-10-20";

    // 1. Busca as 3 lojas
    const stores = await db<{ id: string; slug: string; name: string }[]>`
      SELECT id, slug, name FROM stores ORDER BY name ASC
    `;
    expect(stores.length).toBeGreaterThanOrEqual(3);
    const storePonta = stores.find((s) => s.slug === "ponta-da-fruta")!;
    const storeBalneario = stores.find((s) => s.slug === "balneario")!;
    const storeSantaMonica = stores.find((s) => s.slug === "santa-monica")!;

    // 2. Cria produtos: Banana Prata (ERP 35) e Cenoura (ERP 42)
    const [prodBanana] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (35, 'BANANA PRATA ERP 35', 'CX', 'KG', 30.00, true)
      RETURNING id
    `;
    const [prodCenoura] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (42, 'CENOURA ERP 42', 'CX', 'KG', 30.00, true)
      RETURNING id
    `;

    // 3. Cria fornecedores União Frutas e JEB
    const [suppUniao] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('União Frutas Ltda', '11111111000199', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;
    await db`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('JEB Distribuidora', '22222222000199', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    // 4. Cria pedidos das 3 lojas no ciclo 20/10/2026:
    // - Ponta da Fruta: Banana Prata 7 CX, Cenoura 5 CX
    // - Balneário: Banana Prata 8 CX, Cenoura 4 CX
    // - Santa Mônica: Banana Prata 6 CX, Cenoura 3 CX
    const [orderPonta] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${storePonta.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES
        (${orderPonta.id}::uuid, ${prodBanana.id}::uuid, 0.00, 7.00, 35, 'BANANA PRATA ERP 35', 'CX'),
        (${orderPonta.id}::uuid, ${prodCenoura.id}::uuid, 0.00, 5.00, 42, 'CENOURA ERP 42', 'CX')
    `;

    const [orderBalneario] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${storeBalneario.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES
        (${orderBalneario.id}::uuid, ${prodBanana.id}::uuid, 0.00, 8.00, 35, 'BANANA PRATA ERP 35', 'CX'),
        (${orderBalneario.id}::uuid, ${prodCenoura.id}::uuid, 0.00, 4.00, 42, 'CENOURA ERP 42', 'CX')
    `;

    const [orderSantaMonica] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${storeSantaMonica.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES
        (${orderSantaMonica.id}::uuid, ${prodBanana.id}::uuid, 0.00, 6.00, 35, 'BANANA PRATA ERP 35', 'CX'),
        (${orderSantaMonica.id}::uuid, ${prodCenoura.id}::uuid, 0.00, 3.00, 42, 'CENOURA ERP 42', 'CX')
    `;

    // 5. Marca os dois produtos como comprados nos custos do ciclo
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES
        (${cycleDate}::date, ${prodBanana.id}::uuid, 50.00, true, now(), ${buyerPrincipal.userId}::uuid),
        (${cycleDate}::date, ${prodCenoura.id}::uuid, 35.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // 6. Aloca Banana Prata: 7 CX para Ponta da Fruta no Fornecedor União Frutas
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppUniao.id,
      allocations: [
        {
          productId: prodBanana.id,
          stores: [{ storeId: storePonta.id, destinedQuantity: "7.00" }],
        },
      ],
    });

    // 7. Aloca Cenoura:
    // - Ponta da Fruta: 5 CX (atendimento integral) no União Frutas
    // - Balneário: compra de 2 das 4 CX no União Frutas (corte parcial de 2 CX)
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppUniao.id,
      allocations: [
        {
          productId: prodCenoura.id,
          stores: [
            { storeId: storePonta.id, destinedQuantity: "5.00" },
            { storeId: storeBalneario.id, destinedQuantity: "2.00" },
          ],
        },
      ],
    });

    // 8. Finaliza apenas a conferência de cortes de Ponta da Fruta
    const closePontaResult = await closeStoreWithPreview(buyerPrincipal, cycleDate, storePonta.id);
    expect(closePontaResult.success).toBe(true);

    // 9. TESTE CRÍTICO DO CODEX:
    // Tenta fechar o ciclo geral do comprador.
    // Balneário e Santa Mônica ainda não foram conferidas.
    // DEVE SER BLOQUEADO!
    await expect(
      closeBuyerCycle(buyerPrincipal, cycleDate),
    ).rejects.toThrow(AllocationValidationError);

    // 10. Balneário: comprador confere os cortes
    const closeBalnearioResult = await closeStoreWithPreview(buyerPrincipal, cycleDate, storeBalneario.id);
    expect(closeBalnearioResult.success).toBe(true);
    expect(closeBalnearioResult.cuts).toHaveLength(2);

    const cenouraBalneario = closeBalnearioResult.cuts.find((c) => c.productId === prodCenoura.id);
    expect(cenouraBalneario?.status).toBe("PARTIAL_CUT");
    expect(cenouraBalneario?.orderedQuantity).toBe("4.00");
    expect(cenouraBalneario?.destinedQuantity).toBe("2.00");
    expect(cenouraBalneario?.cutQuantity).toBe("2.00");

    const bananaBalneario = closeBalnearioResult.cuts.find((c) => c.productId === prodBanana.id);
    expect(bananaBalneario?.status).toBe("TOTAL_CUT");
    expect(bananaBalneario?.orderedQuantity).toBe("8.00");
    expect(bananaBalneario?.destinedQuantity).toBe("0.00");
    expect(bananaBalneario?.cutQuantity).toBe("8.00");

    // Ainda não pode fechar o ciclo geral porque Santa Mônica não finalizou
    await expect(
      closeBuyerCycle(buyerPrincipal, cycleDate),
    ).rejects.toThrow(AllocationValidationError);

    // 11. Santa Mônica: finaliza conferência de cortes (Banana 6 CX corte total, Cenoura 3 CX corte total)
    const closeSMResult = await closeStoreWithPreview(buyerPrincipal, cycleDate, storeSantaMonica.id);
    expect(closeSMResult.success).toBe(true);
    expect(closeSMResult.totalCutItems).toBe(2);

    // 12. Agora com as 3 lojas finalizadas, o fechamento geral é autorizado com sucesso!
    const closeCycleResult = await closeBuyerCycle(buyerPrincipal, cycleDate);
    expect(closeCycleResult.success).toBe(true);

    // Verifica workspace após fechamento
    const ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, storePonta.id);
    expect(ws.closure.status).toBe("CLOSED");
    expect(ws.closure.canClose).toBe(true);
  });

  it("3 e 4. Decisões de Não Compra por fornecedor sem afetar outros fornecedores", async () => {
    const cycleDate = "2026-10-21";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (6001, 'MAÇÃ GALA', 'CX', 'KG', 30.00, true)
      RETURNING id
    `;
    const [suppA] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Pomar Sul', '33333333000111', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;
    const [suppB] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Pomar Norte', '44444444000111', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    // Cria pedido para a loja
    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 5.00, 6001, 'MAÇÃ GALA', 'CX')
    `;

    // Marca como comprado nos custos
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES (${cycleDate}::date, ${prod.id}::uuid, 60.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // Marca NÃO COMPRADO no Fornecedor A
    const decA = await setProductSupplierDecision(buyerPrincipal, {
      cycleDate,
      supplierId: suppA.id,
      storeId: store.id,
      productId: prod.id,
      decision: "NOT_PURCHASED",
    });
    expect(decA.success).toBe(true);

    // Fornecedor B vende 5 CX para a loja
    const saveB = await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppB.id,
      allocations: [
        {
          productId: prod.id,
          stores: [{ storeId: store.id, destinedQuantity: "5.00" }],
        },
      ],
    });
    expect(saveB.success).toBe(true);

    // Workspace do Fornecedor A mostra NOT_PURCHASED
    const wsA = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, suppA.id, store.id);
    const pA = wsA.destinationData?.products.find((p) => p.productId === prod.id);
    expect(pA?.supplierDecision).toBe("NOT_PURCHASED");

    // Workspace do Fornecedor B mostra 5.00 CX destinada e SEM decisão de não compra
    const wsB = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, suppB.id, store.id);
    const pB = wsB.destinationData?.products.find((p) => p.productId === prod.id);
    expect(pB?.stores[store.id].destinedQuantity).toBe("5.00");
    expect(pB?.supplierDecision).toBeNull();
  });

  it("5 e 6. Conclusão em lote preservando destinações positivas e reversão de decisão", async () => {
    const cycleDate = "2026-10-22";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [supp] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Horti Vale', '55555555000111', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;
    const [prodPositive] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (7001, 'ALFACE AMERICANA', 'CX', 'UN', 30.00, true)
      RETURNING id
    `;
    const [prodZero] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (7002, 'RÚCULA HIDROPÔNICA', 'CX', 'UN', 30.00, true)
      RETURNING id
    `;

    // Vincula ambos os produtos ao fornecedor Horti Vale
    await db`
      INSERT INTO product_suppliers (product_id, supplier_id, is_primary, is_exclusive, active)
      VALUES
        (${prodPositive.id}::uuid, ${supp.id}::uuid, true, false, true),
        (${prodZero.id}::uuid, ${supp.id}::uuid, true, false, true)
    `;

    // Pedido dos produtos
    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES
        (${order.id}::uuid, ${prodPositive.id}::uuid, 0.00, 10.00, 7001, 'ALFACE AMERICANA', 'CX'),
        (${order.id}::uuid, ${prodZero.id}::uuid, 0.00, 5.00, 7002, 'RÚCULA HIDROPÔNICA', 'CX')
    `;

    // Marca ambos como comprados nos custos
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES
        (${cycleDate}::date, ${prodPositive.id}::uuid, 20.00, true, now(), ${buyerPrincipal.userId}::uuid),
        (${cycleDate}::date, ${prodZero.id}::uuid, 15.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // Salva 10 CX para prodPositive
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      allocations: [
        {
          productId: prodPositive.id,
          stores: [{ storeId: store.id, destinedQuantity: "10.00" }],
        },
      ],
    });

    // Conclusão em lote do fornecedor para esta loja
    const batchResult = await concludeSupplierStoreReview(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      storeId: store.id,
      expectedProductIds: [prodZero.id],
    });
    expect(batchResult.success).toBe(true);

    // Lê workspace para verificar que:
    // - prodPositive continuou com 10.00 CX
    // - prodZero foi marcado como NOT_PURCHASED
    const ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, supp.id, store.id);
    const itemPos = ws.destinationData?.products.find((p) => p.productId === prodPositive.id);
    expect(itemPos?.stores[store.id].destinedQuantity).toBe("10.00");
    expect(itemPos?.supplierDecision).toBeNull();

    const itemZero = ws.destinationData?.products.find((p) => p.productId === prodZero.id);
    expect(itemZero?.supplierDecision).toBe("NOT_PURCHASED");

    // Testa Reversão da decisão em prodZero
    const revResult = await revertProductSupplierDecision(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      storeId: store.id,
      productId: prodZero.id,
    });
    expect(revResult.success).toBe(true);

    const wsAfterRev = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, supp.id, store.id);
    const itemZeroAfter = wsAfterRev.destinationData?.products.find((p) => p.productId === prodZero.id);
    expect(itemZeroAfter?.supplierDecision).toBeNull();
  });

  it("11 e 12. Invalidação automática (Staleness) após alteração de pedido ou destinações", async () => {
    const cycleDate = "2026-10-23";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (8001, 'BATATA INGLESA', 'SC', 'KG', 25.00, true)
      RETURNING id
    `;
    const [supp] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Batateira Central', '66666666000111', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    // Cria pedido inicial
    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 20.00, 8001, 'BATATA INGLESA', 'SC')
    `;

    // Marca como comprado nos custos
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES (${cycleDate}::date, ${prod.id}::uuid, 40.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // Destina 20 SC
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      allocations: [
        {
          productId: prod.id,
          stores: [{ storeId: store.id, destinedQuantity: "20.00" }],
        },
      ],
    });

    // Finaliza conferência da loja
    await closeStoreWithPreview(buyerPrincipal, cycleDate, store.id);

    // Estado antes da alteração: CLOSED e NÃO stale
    let ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, store.id);
    expect(ws.storeSummary[store.id].closureStatus).toBe("CLOSED");
    expect(ws.storeSummary[store.id].isStale).toBe(false);

    // Alteração de destinação: comprador ajusta para 18 SC
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      allocations: [
        {
          productId: prod.id,
          stores: [{ storeId: store.id, destinedQuantity: "18.00" }],
        },
      ],
    });

    // Estado após alteração de destinação: detecta STALENESS
    ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, store.id);
    expect(ws.storeSummary[store.id].isStale).toBe(true);
    expect(ws.storeSummary[store.id].staleReason).toContain("Destinações da loja foram alteradas");

    // Reconferência e novo fechamento resolve o staleness
    await closeStoreWithPreview(buyerPrincipal, cycleDate, store.id);
    ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, store.id);
    expect(ws.storeSummary[store.id].isStale).toBe(false);

    // Alteração de pedido: nova revisão do pedido submetida pela loja (revisão 2)
    await db`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 2, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // Estado após novo pedido: detecta STALENESS
    ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, store.id);
    expect(ws.storeSummary[store.id].isStale).toBe(true);
    expect(ws.storeSummary[store.id].staleReason).toContain("Pedido da loja foi atualizado");
  });

  it("14. Trava de segurança para descarte de destinação positiva", async () => {
    const cycleDate = "2026-10-24";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9001, 'LARANJA PERA', 'CX', 'KG', 25.00, true)
      RETURNING id
    `;
    const [supp] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Citrus Brasil', '77777777000111', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    // Cria pedido
    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 15.00, 9001, 'LARANJA PERA', 'CX')
    `;

    // Marca como comprado nos custos
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES (${cycleDate}::date, ${prod.id}::uuid, 30.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // Destina 15 CX
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      allocations: [
        {
          productId: prod.id,
          stores: [{ storeId: store.id, destinedQuantity: "15.00" }],
        },
      ],
    });

    // Tentativa de marcar NOT_PURCHASED sem confirmação explícita (confirmRemoveDestined = false)
    await expect(
      setProductSupplierDecision(buyerPrincipal, {
        cycleDate,
        supplierId: supp.id,
        storeId: store.id,
        productId: prod.id,
        decision: "NOT_PURCHASED",
        confirmRemoveDestined: false,
      }),
    ).rejects.toThrow(AllocationValidationError);

    // Com confirmação explícita (confirmRemoveDestined = true), destinação é zerada e decisão registrada
    const result = await setProductSupplierDecision(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      storeId: store.id,
      productId: prod.id,
      decision: "NOT_PURCHASED",
      confirmRemoveDestined: true,
    });
    expect(result.success).toBe(true);

    const ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, supp.id, store.id);
    const p = ws.destinationData?.products.find((item) => item.productId === prod.id);
    expect(p?.stores[store.id].destinedQuantity).toBe("0.00");
    expect(p?.supplierDecision).toBe("NOT_PURCHASED");
  });

  it("15 e 16. Reabertura da conferência da loja com histórico e justificativa auditada", async () => {
    const cycleDate = "2026-10-25";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;

    // O ciclo é histórico em relação à criação do banco temporário de CI.
    // Registra atividade real para tornar a loja participante sem alterar a regra de produção.
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9025, 'MAMÃO FORMOSA', 'CX', 'KG', 25.00, true)
      RETURNING id
    `;
    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 3.00, 9025, 'MAMÃO FORMOSA', 'CX')
    `;

    // Fecha loja
    await closeStoreWithPreview(buyerPrincipal, cycleDate, store.id);
    const closedWorkspace = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, store.id);
    expect(closedWorkspace.storeClosures[store.id].status).toBe("CLOSED");

    // Reabre conferência da loja informando justificativa
    const reopenResult = await reopenStoreCycle(buyerPrincipal, {
      cycleDate,
      storeId: store.id,
      reason: "Correção de sobra de produto no caminhão",
    });
    expect(reopenResult.success).toBe(true);

    // Verifica que status voltou para OPEN e a justificativa foi registrada
    const ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, store.id);
    expect(ws.storeSummary[store.id].closureStatus).toBe("OPEN");
    expect(ws.storeClosures[store.id].status).toBe("OPEN");
    expect(ws.storeClosures[store.id].reopenReason).toBe("Correção de sobra de produto no caminhão");

    // Verifica registro de auditoria imutável em audit_events
    const [auditLog] = await db<{ action: string; metadata: { reason?: string } }[]>`
      SELECT action, metadata
      FROM audit_events
      WHERE action = 'STORE_CYCLE_REOPENED'
        AND entity_id = ${store.id}
      ORDER BY created_at DESC
      LIMIT 1
    `;
    expect(auditLog).toBeDefined();
    expect(auditLog.metadata.reason).toBe("Correção de sobra de produto no caminhão");
  });

  it("7 e 8. Transferência e Divisão de compras entre fornecedores com soma conjunta", async () => {
    const cycleDate = "2026-10-26";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9050, 'MELÃO REI', 'CX', 'UN', 30.00, true)
      RETURNING id
    `;
    const [suppA] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Melões do Vale', '88888888000111', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;
    const [suppB] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Frutas Tropical', '99999999000111', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    // Pedido de 10 CX
    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 10.00, 9050, 'MELÃO REI', 'CX')
    `;
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES (${cycleDate}::date, ${prod.id}::uuid, 40.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // 1. Salva 10 CX no Fornecedor A
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppA.id,
      allocations: [
        {
          productId: prod.id,
          stores: [{ storeId: store.id, destinedQuantity: "10.00" }],
        },
      ],
    });

    // 2. Tenta salvar no Fornecedor B sem resolução -> conflito detectado
    let conflictFingerprint: string | undefined;
    try {
      await saveSupplierAllocations(buyerPrincipal, {
        cycleDate,
        supplierId: suppB.id,
        allocations: [
          {
            productId: prod.id,
            stores: [{ storeId: store.id, destinedQuantity: "10.00" }],
          },
        ],
      });
      throw new Error("Deveria ter lançado AllocationDestinationConflictError");
    } catch (err) {
      expect(err).toBeInstanceOf(AllocationDestinationConflictError);
      conflictFingerprint = (err as AllocationDestinationConflictError).conflicts[0].fingerprint;
    }

    // 3. Resolve conflito com TRANSFER: transfere tudo para o Fornecedor B
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppB.id,
      allocations: [
        {
          productId: prod.id,
          stores: [
            {
              storeId: store.id,
              destinedQuantity: "10.00",
              conflictResolution: "TRANSFER",
              conflictFingerprint,
            },
          ],
        },
      ],
    });

    // Fornecedor A foi zerado e Fornecedor B tem 10 CX
    const wsSuppA = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, suppA.id, store.id);
    const pSuppA = wsSuppA.destinationData?.products.find((p) => p.productId === prod.id);
    expect(pSuppA?.stores[store.id].destinedQuantity).toBe("0.00");

    const wsSuppB = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, suppB.id, store.id);
    const pSuppB = wsSuppB.destinationData?.products.find((p) => p.productId === prod.id);
    expect(pSuppB?.stores[store.id].destinedQuantity).toBe("10.00");

    // 4. Divisão entre fornecedores: Fornecedor A recebe 4 CX e Fornecedor B 6 CX com SPLIT_CONFIRMED
    let splitFingerprintA: string | undefined;
    try {
      await saveSupplierAllocations(buyerPrincipal, {
        cycleDate,
        supplierId: suppA.id,
        allocations: [
          {
            productId: prod.id,
            stores: [{ storeId: store.id, destinedQuantity: "4.00" }],
          },
        ],
      });
      throw new Error("Deveria ter lançado conflito");
    } catch (err) {
      expect(err).toBeInstanceOf(AllocationDestinationConflictError);
      splitFingerprintA = (err as AllocationDestinationConflictError).conflicts[0].fingerprint;
    }

    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppA.id,
      allocations: [
        {
          productId: prod.id,
          stores: [
            {
              storeId: store.id,
              destinedQuantity: "4.00",
              conflictResolution: "SPLIT_CONFIRMED",
              conflictFingerprint: splitFingerprintA,
            },
          ],
        },
      ],
    });

    let splitFingerprintB: string | undefined;
    try {
      await saveSupplierAllocations(buyerPrincipal, {
        cycleDate,
        supplierId: suppB.id,
        allocations: [
          {
            productId: prod.id,
            stores: [{ storeId: store.id, destinedQuantity: "6.00" }],
          },
        ],
      });
      throw new Error("Deveria ter lançado conflito");
    } catch (err) {
      expect(err).toBeInstanceOf(AllocationDestinationConflictError);
      splitFingerprintB = (err as AllocationDestinationConflictError).conflicts[0].fingerprint;
    }

    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppB.id,
      allocations: [
        {
          productId: prod.id,
          stores: [
            {
              storeId: store.id,
              destinedQuantity: "6.00",
              conflictResolution: "SPLIT_CONFIRMED",
              conflictFingerprint: splitFingerprintB,
            },
          ],
        },
      ],
    });

    // Fecha conferência da loja: soma dos fornecedores é 4 + 6 = 10 CX (FULFILLED sem cortes!)
    const closeRes = await closeStoreWithPreview(buyerPrincipal, cycleDate, store.id);
    const cutItem = closeRes.cuts.find((c) => c.productId === prod.id);
    expect(cutItem?.status).toBe("FULFILLED");
    expect(cutItem?.destinedQuantity).toBe("10.00");
    expect(cutItem?.cutQuantity).toBe("0.00");
  });

  it("9. Validação estrita de Exclusividade de fornecedor", async () => {
    const cycleDate = "2026-10-27";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prodExcl] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9060, 'PRODUTO EXCLUSIVO A', 'CX', 'KG', 30.00, true)
      RETURNING id
    `;
    const [suppExcl] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Fornecedor Dono Exclusivo', '12121212000111', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;
    const [suppOutro] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Fornecedor Intruso', '13131313000111', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    // Vincula exclusividade em product_suppliers
    await db`
      INSERT INTO product_suppliers (product_id, supplier_id, is_primary, is_exclusive, active)
      VALUES (${prodExcl.id}::uuid, ${suppExcl.id}::uuid, true, true, true)
    `;

    // Pedido
    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prodExcl.id}::uuid, 0.00, 5.00, 9060, 'PRODUTO EXCLUSIVO A', 'CX')
    `;
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES (${cycleDate}::date, ${prodExcl.id}::uuid, 25.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // Tentar alocar no fornecedor intruso bloqueia com ExclusivityViolationError
    await expect(
      saveSupplierAllocations(buyerPrincipal, {
        cycleDate,
        supplierId: suppOutro.id,
        allocations: [
          {
            productId: prodExcl.id,
            stores: [{ storeId: store.id, destinedQuantity: "5.00" }],
          },
        ],
      }),
    ).rejects.toThrow(ExclusivityViolationError);

    // Alocar no fornecedor exclusivo passa com sucesso
    const saveExcl = await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppExcl.id,
      allocations: [
        {
          productId: prodExcl.id,
          stores: [{ storeId: store.id, destinedQuantity: "5.00" }],
        },
      ],
    });
    expect(saveExcl.success).toBe(true);
  });

  it("10. Compras de Oportunidade com snapshot ADDITIONAL na conferência", async () => {
    const cycleDate = "2026-10-28";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prodOpp] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9070, 'ABACAXI PEROLA OPORTUNIDADE', 'CX', 'UN', 30.00, true)
      RETURNING id
    `;
    const [supp] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Distribuidora de Abacaxi', '14141414000111', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    // Salva compra de oportunidade (sem pedido) com isOpportunityConfirmed = true
    const saveOpp = await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      allocations: [
        {
          productId: prodOpp.id,
          isOpportunityConfirmed: true,
          stores: [{ storeId: store.id, destinedQuantity: "8.00" }],
        },
      ],
    });
    expect(saveOpp.success).toBe(true);

    // Fecha conferência da loja: o item aparece com status ADDITIONAL
    const closeRes = await closeStoreWithPreview(buyerPrincipal, cycleDate, store.id);
    const oppCut = closeRes.cuts.find((c) => c.productId === prodOpp.id);
    expect(oppCut).toBeDefined();
    expect(oppCut?.status).toBe("ADDITIONAL");
    expect(oppCut?.orderedQuantity).toBe("0.00");
    expect(oppCut?.destinedQuantity).toBe("8.00");
    expect(oppCut?.cutQuantity).toBe("0.00");
  });

  it("17. Compatibilidade dos ciclos históricos sem registros em store_closures", async () => {
    const historicCycleDate = "2026-09-01";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;

    // Insere fechamento histórico antigo (migration 0015) sem registros na nova tabela 0016
    await db`
      INSERT INTO purchase_cycle_buyer_closures (purchase_cycle_date, status, closed_at, closed_by)
      VALUES (${historicCycleDate}::date, 'CLOSED', now(), ${buyerPrincipal.userId}::uuid)
    `;

    // O sistema carrega o ciclo histórico sem crash e preserva status CLOSED
    const ws = await readBuyerAllocationWorkspace(buyerPrincipal, historicCycleDate, null, store.id);
    expect(ws.closure.status).toBe("CLOSED");
    expect(ws.storeClosures).toBeDefined();
    // Loja histórica não é invalidada nem impede leitura
    expect(ws.cycleDate).toBe(historicCycleDate);
  });

  it("18. Concorrência otimista: alteração de custos invalida fechamento pendente da loja (costs_hash)", async () => {
    const cycleDate = "2026-10-29";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9080, 'MELÃO REI', 'CX', 'UN', 30.00, true)
      RETURNING id
    `;
    const [supp] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Distribuidora Rei', '15151515000199', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    // 1. Cria pedido para a loja
    const [order] = await db<{ id: string; revision: number }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id, revision
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 10.00, 9080, 'MELÃO REI', 'CX')
    `;

    // 2. Registra compra nos custos e destina produto
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES (${cycleDate}::date, ${prod.id}::uuid, 50.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      allocations: [{ productId: prod.id, stores: [{ storeId: store.id, destinedQuantity: "10.00" }] }],
    });

    // 3. Lê workspace e obtém custos_hash corrente
    const wsBefore = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, supp.id, store.id);
    const cutsSummaryBefore = wsBefore.storeClosures[store.id];
    const originalCostsHash = cutsSummaryBefore.costsHash;

    // 4. Simula comprador mantendo tela aberta enquanto custos mudam (desmarca produto como comprado)
    await db`
      UPDATE purchase_cycle_product_costs
      SET purchased = false, purchased_at = NULL, version = version + 1
      WHERE purchase_cycle_date = ${cycleDate}::date AND product_id = ${prod.id}::uuid
    `;

    // 5. Comprador tenta confirmar fechamento com expectedCostsHash antigo
    await expect(
      closeStoreCycle(buyerPrincipal, {
        cycleDate,
        storeId: store.id,
        expectedOrderId: cutsSummaryBefore.previewOrderId,
        expectedOrderRevision: cutsSummaryBefore.previewOrderRevision,
        expectedAllocationsHash: cutsSummaryBefore.previewAllocationsHash,
        expectedCostsHash: originalCostsHash!,
      }),
    ).rejects.toThrow(AllocationDestinationConflictError);

    // 6. Atualiza o workspace e confirma com o novo hash
    const wsAfter = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, supp.id, store.id);
    const newCostsHash = wsAfter.storeClosures[store.id].costsHash;
    expect(newCostsHash).not.toBe(originalCostsHash);

    const closeRes = await closeStoreCycle(buyerPrincipal, {
      cycleDate,
      storeId: store.id,
      expectedOrderId: wsAfter.storeClosures[store.id].previewOrderId,
      expectedOrderRevision: wsAfter.storeClosures[store.id].previewOrderRevision,
      expectedAllocationsHash: wsAfter.storeClosures[store.id].previewAllocationsHash,
      expectedCostsHash: newCostsHash!,
    });
    expect(closeRes.status).toBe("CLOSED");
  });

  it("19. Conclusão em lote rejeita operação se houver divergência em expectedProductIds", async () => {
    const cycleDate = "2026-10-30";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prodA] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9091, 'MANGA TOMMY', 'CX', 'UN', 30.00, true)
      RETURNING id
    `;
    const [prodB] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9092, 'MANGA PALMER', 'CX', 'UN', 30.00, true)
      RETURNING id
    `;
    const [supp] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Distribuidora de Mangas', '16161616000199', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    // Vincula produtos ao fornecedor
    await db`
      INSERT INTO product_suppliers (product_id, supplier_id)
      VALUES (${prodA.id}::uuid, ${supp.id}::uuid), (${prodB.id}::uuid, ${supp.id}::uuid)
    `;

    // Cria pedidos
    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES
        (${order.id}::uuid, ${prodA.id}::uuid, 0.00, 5.00, 9091, 'MANGA TOMMY', 'CX'),
        (${order.id}::uuid, ${prodB.id}::uuid, 0.00, 5.00, 9092, 'MANGA PALMER', 'CX')
    `;

    // Marca ambos como comprados nos custos
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES
        (${cycleDate}::date, ${prodA.id}::uuid, 45.00, true, now(), ${buyerPrincipal.userId}::uuid),
        (${cycleDate}::date, ${prodB.id}::uuid, 48.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // Envia lista esperada incompleta (ex: apenas prodA quando o backend identifica prodA e prodB pendentes)
    await expect(
      concludeSupplierStoreReview(buyerPrincipal, {
        cycleDate,
        supplierId: supp.id,
        storeId: store.id,
        expectedProductIds: [prodA.id],
      }),
    ).rejects.toThrow(AllocationDestinationConflictError);

    // Envia a lista completa exata: sucesso
    const result = await concludeSupplierStoreReview(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      storeId: store.id,
      expectedProductIds: [prodA.id, prodB.id],
    });
    expect(result.success).toBe(true);
    expect(result.affectedCount).toBe(2);
  });

  it("20. Histórico append-only preserva versões imutáveis em purchase_cycle_store_closures", async () => {
    const cycleDate = "2026-10-31";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9095, 'UVA NIAGARA', 'CX', 'UN', 30.00, true)
      RETURNING id
    `;
    const [supp] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Uvas do Vale', '17171717000199', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 10.00, 9095, 'UVA NIAGARA', 'CX')
    `;

    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES (${cycleDate}::date, ${prod.id}::uuid, 40.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      allocations: [{ productId: prod.id, stores: [{ storeId: store.id, destinedQuantity: "6.00" }] }],
    });

    // 1. Primeiro fechamento (versão 1)
    const closureV1 = await closeStoreWithPreview(buyerPrincipal, cycleDate, store.id);
    expect(closureV1.version).toBe(1);
    expect(closureV1.isCurrent).toBe(true);

    // 2. Reabre conferência
    await reopenStoreCycle(buyerPrincipal, {
      cycleDate,
      storeId: store.id,
      reason: "Ajuste na quantidade de caixas recebidas",
    });

    // 3. Modifica destinação para 8.00
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      allocations: [{ productId: prod.id, stores: [{ storeId: store.id, destinedQuantity: "8.00" }] }],
    });

    // 4. Segundo fechamento (versão 3, após versão 2 de reabertura)
    const closureV2 = await closeStoreWithPreview(buyerPrincipal, cycleDate, store.id);
    expect(closureV2.version).toBe(3);
    expect(closureV2.isCurrent).toBe(true);

    // 5. Verifica diretamente no banco que TODAS as versões existem de forma imutável (append-only)
    const closureRows = await db<{
      version: number;
      is_current: boolean;
      status: string;
      total_destined_items: number;
      total_cut_items: number;
    }[]>`
      SELECT version, is_current, status, total_destined_items, total_cut_items
      FROM purchase_cycle_store_closures
      WHERE purchase_cycle_date = ${cycleDate}::date
        AND store_id = ${store.id}::uuid
      ORDER BY version ASC
    `;

    expect(closureRows).toHaveLength(3);
    expect(closureRows[0].version).toBe(1);
    expect(closureRows[0].status).toBe("CLOSED");
    expect(closureRows[0].is_current).toBe(false);
    expect(closureRows[1].version).toBe(2);
    expect(closureRows[1].status).toBe("REOPENED");
    expect(closureRows[1].is_current).toBe(false);
    expect(closureRows[2].version).toBe(3);
    expect(closureRows[2].status).toBe("CLOSED");
    expect(closureRows[2].is_current).toBe(true);
  });

  it("21. Lojas participantes históricas são preservadas mesmo com inativação subsequente", async () => {
    const cycleDate = "2026-11-01";
    // 1. Cria uma loja temporária ativa
    const [tempStore] = await db<{ id: string; name: string }[]>`
      INSERT INTO stores (name, slug, active)
      VALUES ('MultiShow Filial Temporária', 'filial-temporaria', true)
      RETURNING id, name
    `;

    // 2. Cria pedido para a loja temporária no ciclo
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9099, 'PÊSSEGO NACIONAL', 'CX', 'UN', 30.00, true)
      RETURNING id
    `;
    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${tempStore.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 2.00, 9099, 'PÊSSEGO NACIONAL', 'CX')
    `;

    // 3. Consulta workspace (registra tempStore como loja participante do ciclo 2026-11-01)
    const ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, tempStore.id);
    expect(ws.stores.some((s) => s.id === tempStore.id)).toBe(true);

    // 4. Inativa a loja posteriormente
    await db`UPDATE stores SET active = false WHERE id = ${tempStore.id}::uuid`;

    // 5. Nova leitura do workspace para o ciclo histórico continua identificando tempStore como participante
    const wsHistoric = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, tempStore.id);
    expect(wsHistoric.stores.some((s) => s.id === tempStore.id)).toBe(true);

    // 6. O fechamento geral do ciclo exige conferência de tempStore
    await expect(
      closeBuyerCycle(buyerPrincipal, cycleDate),
    ).rejects.toThrow(AllocationValidationError);
  });

  it("22. CRÍTICA H1: Lojas com atividade posterior não são ignoradas e impedem fechamento geral", async () => {
    // Data futura: a participação inicial considera lojas criadas até a data do
    // ciclo, e o banco de teste cria as lojas no dia da execução.
    const cycleDate = "2027-01-12";
    // Todas as lojas: Balneário está inativa (migração 0029), mas um pedido tardio dela
    // num ciclo aberto continua sendo atividade legítima que segura o fechamento geral.
    const stores = await db<{ id: string; slug: string; name: string }[]>`
      SELECT id, slug, name FROM stores ORDER BY slug
    `;
    const storePonta = stores.find((s) => s.slug === "ponta-da-fruta")!;
    const storeBalneario = stores.find((s) => s.slug === "balneario")!;
    const storeSantaMonica = stores.find((s) => s.slug === "santa-monica")!;

    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9101, 'ABACAXI PEROLA', 'CX', 'UN', 25.00, true)
      RETURNING id
    `;

    // 1. Apenas Ponta da Fruta submete pedido inicialmente
    const [orderPonta] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${storePonta.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${orderPonta.id}::uuid, ${prod.id}::uuid, 0.00, 5.00, 9101, 'ABACAXI PEROLA', 'CX')
    `;

    // 2. Primeira leitura do ciclo
    await resolveParticipatingStores(db, cycleDate);

    // 3. Ponta confere e finaliza cortes
    await closeStoreWithPreview(buyerPrincipal, cycleDate, storePonta.id);

    // 4. Balneário subseqüentemente insere um pedido ativo no ciclo
    const [orderBalneario] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${storeBalneario.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${orderBalneario.id}::uuid, ${prod.id}::uuid, 0.00, 4.00, 9101, 'ABACAXI PEROLA', 'CX')
    `;

    // 5. Tentativa de fechamento geral do comprador DEVE SER BLOQUEADA
    await expect(
      closeBuyerCycle(buyerPrincipal, cycleDate),
    ).rejects.toThrow(AllocationValidationError);

    // 6. Confere Balneário e Santa Mônica
    await closeStoreWithPreview(buyerPrincipal, cycleDate, storeBalneario.id);
    await closeStoreWithPreview(buyerPrincipal, cycleDate, storeSantaMonica.id);

    // 7. Agora com todas as lojas participantes conferidas, fecha com sucesso
    const closeRes = await closeBuyerCycle(buyerPrincipal, cycleDate);
    expect(closeRes.success).toBe(true);
  });

  it("23. ALTA H2: Reconferência da loja após reabertura com os hashes da prévia exibida conclui com sucesso", async () => {
    const cycleDate = "2026-11-03";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9102, 'MELAO AMARELO', 'CX', 'UN', 20.00, true)
      RETURNING id
    `;
    const [supp] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Melões do Nordeste', '33333333000177', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 10.00, 9102, 'MELAO AMARELO', 'CX')
    `;
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES (${cycleDate}::date, ${prod.id}::uuid, 35.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // 1. Destina 6 CX e fecha a loja (v1)
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      allocations: [{ productId: prod.id, stores: [{ storeId: store.id, destinedQuantity: "6.00" }] }],
    });
    const closure1 = await closeStoreWithPreview(buyerPrincipal, cycleDate, store.id);
    expect(closure1.status).toBe("CLOSED");

    // 2. Reabre loja com justificativa
    await reopenStoreCycle(buyerPrincipal, {
      cycleDate,
      storeId: store.id,
      reason: "Chegada de lote complementar pelo fornecedor",
    });

    // 3. Altera destinação de 6.00 para 8.00
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      allocations: [{ productId: prod.id, stores: [{ storeId: store.id, destinedQuantity: "8.00" }] }],
    });

    // 4. Lê workspace para obter a prévia recalculada exibida ao usuário
    const ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, supp.id, store.id);
    const storeClosureSummary = ws.storeClosures[store.id];
    expect(storeClosureSummary.status).toBe("OPEN");

    // O previewAllocationsHash DEVE ser o hash das 8 CX, e NÃO o hash das 6 CX do fechamento anterior!
    expect(storeClosureSummary.previewAllocationsHash).toBeDefined();

    // 5. Confirmação usando os hashes fornecidos na leitura (exatamente como o front-end envia)
    const reconferenceResult = await closeStoreCycle(buyerPrincipal, {
      cycleDate,
      storeId: store.id,
      expectedOrderId: storeClosureSummary.previewOrderId,
      expectedOrderRevision: storeClosureSummary.previewOrderRevision,
      expectedAllocationsHash: storeClosureSummary.previewAllocationsHash,
      expectedCostsHash: storeClosureSummary.previewCostsHash,
    });

    expect(reconferenceResult.success).toBe(true);
    expect(reconferenceResult.status).toBe("CLOSED");
  });

  it("24. CRÍTICA H3: Concorrência real entre persistPurchaseCost e closeBuyerCycle (ambas as ordens serializadas via gate determinístico)", async () => {
    // Garante que o namespace é 424242
    expect(BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE).toBe(424242);

    const gateClient = postgres(testDatabaseUrl, { max: 1 });

    try {
      // ==========================================
      // Ordem A: persistPurchaseCost adquire a trava primeiro.
      // closeBuyerCycle tenta fechar concorrentemente e fica bloqueado até o commit do custo.
      // Observamos diretamente em pg_locks que existe um PID holder (granted = true)
      // e outro PID waiter distinto (granted = false) no namespace 424242 e ciclo cycleDateA.
      // Ao liberar, closeBuyerCycle detecta que a conferência ficou desatualizada pelo novo custo e rejeita o fechamento.
      // ==========================================
      const cycleDateA = "2026-11-04";
      const [prodA] = await db<{ id: string }[]>`
        INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
        VALUES (9103, 'MANGA PALMER A', 'CX', 'UN', 25.00, true)
        RETURNING id
      `;
      const storesA = await resolveParticipatingStores(db, cycleDateA);
      for (const st of storesA) {
        await closeStoreWithPreview(buyerPrincipal, cycleDateA, st.id);
      }

      // Gate determinístico: trava de sessão (888888, 1) retém persistPurchaseCost dentro de sua transação
      await gateClient`SELECT pg_advisory_lock(888888, 1)`;

      await db.unsafe(`
        CREATE OR REPLACE FUNCTION trg_wait_cost_xact() RETURNS trigger AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(888888, 1);
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;

        DROP TRIGGER IF EXISTS test_wait_cost_xact ON purchase_cycle_product_costs;
        CREATE TRIGGER test_wait_cost_xact
        BEFORE INSERT OR UPDATE ON purchase_cycle_product_costs
        FOR EACH ROW EXECUTE FUNCTION trg_wait_cost_xact();
      `);

      let costPromiseA: ReturnType<typeof persistPurchaseCost> | null = null;
      let closePromiseA: ReturnType<typeof closeBuyerCycle> | null = null;
      const targetBackendsA: TargetBackendIdentity[] = [];

      try {
        costPromiseA = persistPurchaseCost(buyerPrincipal, {
          cycleDate: cycleDateA,
          productId: prodA.id,
          cost: "60.00",
          purchased: true,
          expectedVersion: 0,
        });

        // Espera determinística: aguarda persistPurchaseCost chegar ao trigger e pausar no gate
        const waitCostPausedDeadline = Date.now() + 5000;
        let costPaused = false;
        let costPausedPid: number | null = null;
        while (Date.now() < waitCostPausedDeadline) {
          const [lock] = await db<{ exists: boolean; pid: number }[]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_locks l
              JOIN pg_database d ON d.oid = l.database
              WHERE d.datname = current_database()
                AND l.locktype = 'advisory'
                AND l.classid = 888888
                AND l.objid = 1
                AND l.granted = false
            ) as exists,
            (
              SELECT l.pid FROM pg_locks l
              JOIN pg_database d ON d.oid = l.database
              WHERE d.datname = current_database()
                AND l.locktype = 'advisory'
                AND l.classid = 888888
                AND l.objid = 1
                AND l.granted = false
              LIMIT 1
            ) as pid
          `;
          if (lock?.exists) {
            costPaused = true;
            costPausedPid = lock.pid;
            addTargetBackend(targetBackendsA, await captureBackendIdentity(db, costPausedPid, "persistPurchaseCost-24A"));
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(costPaused).toBe(true);
        expect(costPausedPid).not.toBeNull();

        // Dispara closeBuyerCycle concorrentemente - garantido a encontrar a trava já retida por persistPurchaseCost
        closePromiseA = closeBuyerCycle(buyerPrincipal, cycleDateA);

        // Observa ativamente pg_locks comprovando sobreposição real e determinística:
        // um PID holder (granted = true) e outro PID waiter (granted = false)
        let observedLockContentionA = false;
        let holderPidA: number | null = null;
        let waiterPidA: number | null = null;

        const deadlineA = Date.now() + 5000;
        while (Date.now() < deadlineA) {
          const locks = await db<{ pid: number; granted: boolean }[]>`
            SELECT l.pid, l.granted
            FROM pg_locks l
            JOIN pg_database d ON d.oid = l.database
            WHERE d.datname = current_database()
              AND l.locktype = 'advisory'
              AND l.classid = ${BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE}
              AND l.objsubid = 2
              AND l.objid::int = hashtext(${cycleDateA}::text)
          `;
          const holder = locks.find((l) => l.granted === true);
          const waiter = locks.find((l) => l.granted === false);
          if (holder && waiter && holder.pid !== waiter.pid) {
            observedLockContentionA = true;
            holderPidA = holder.pid;
            waiterPidA = waiter.pid;
            addTargetBackend(targetBackendsA, await captureBackendIdentity(db, waiterPidA, "closeBuyerCycle-24A"));
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }

        expect(observedLockContentionA).toBe(true);
        expect(holderPidA).toBe(costPausedPid); // Comprova que persistPurchaseCost é o detentor
        expect(waiterPidA).not.toBeNull();
        expect(waiterPidA).not.toBe(holderPidA);

        // Libera o gate para permitir que persistPurchaseCost conclua e commite
        await gateClient`SELECT pg_advisory_unlock(888888, 1)`;

        const [costRes, closeErr] = await Promise.all([
          costPromiseA,
          closePromiseA.catch((err) => err),
        ]);

        expect(costRes.cost).toBe("60.00");
        expect(costRes.purchased).toBe(true);
        expect(closeErr).toBeInstanceOf(AllocationValidationError);
        expect(closeErr.message).toMatch(/não foram conferidas ou estão desatualizadas|produto\(s\) comprado\(s\) sem fornecedor/);

        // Comprova que o ciclo permaneceu aberto
        const [cycleClosureA] = await db<{ status: string }[]>`
          SELECT status FROM purchase_cycle_buyer_closures WHERE purchase_cycle_date = ${cycleDateA}::date
        `;
        expect(cycleClosureA?.status ?? "OPEN").not.toBe("CLOSED");
      } finally {
        await cleanupTestGates({
          gateClient,
          db,
          promises: [costPromiseA, closePromiseA].filter(Boolean) as Promise<unknown>[],
          targetBackends: targetBackendsA,
          triggers: [{ name: "test_wait_cost_xact", table: "purchase_cycle_product_costs" }],
          functions: ["trg_wait_cost_xact()"],
        });

        // Comprova ausência de locks residuais
        const [locksCountA] = await db<{ count: number }[]>`
          SELECT count(*)::int as count FROM pg_locks l
          JOIN pg_database d ON d.oid = l.database
          WHERE d.datname = current_database()
            AND l.locktype = 'advisory'
            AND l.classid IN (888888, ${BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE})
        `;
        expect(locksCountA.count).toBe(0);
      }

      // ==========================================
      // Ordem B: closeBuyerCycle adquire a trava primeiro e fecha o ciclo.
      // persistPurchaseCost tenta salvar custo concorrentemente e é bloqueado.
      // Observamos em pg_locks o lock ativo (granted=true) e o waiter (granted=false).
      // Ao adquirir a trava, encontra o ciclo já fechado e lança CycleClosedError.
      // ==========================================
      const cycleDateB = "2026-11-14";
      const [prodB] = await db<{ id: string }[]>`
        INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
        VALUES (9124, 'MANGA PALMER B', 'CX', 'UN', 25.00, true)
        RETURNING id
      `;
      const storesB = await resolveParticipatingStores(db, cycleDateB);
      for (const st of storesB) {
        await closeStoreWithPreview(buyerPrincipal, cycleDateB, st.id);
      }

      // Gate determinístico: trava de sessão (888888, 2) retém closeBuyerCycle dentro de sua transação
      await gateClient`SELECT pg_advisory_lock(888888, 2)`;

      await db.unsafe(`
        CREATE OR REPLACE FUNCTION trg_wait_buyer_close_xact() RETURNS trigger AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(888888, 2);
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;

        DROP TRIGGER IF EXISTS test_wait_buyer_close_xact ON purchase_cycle_buyer_closures;
        CREATE TRIGGER test_wait_buyer_close_xact
        BEFORE INSERT OR UPDATE ON purchase_cycle_buyer_closures
        FOR EACH ROW EXECUTE FUNCTION trg_wait_buyer_close_xact();
      `);

      let closePromiseB: ReturnType<typeof closeBuyerCycle> | null = null;
      let costPromiseB: ReturnType<typeof persistPurchaseCost> | null = null;
      const targetBackendsB: TargetBackendIdentity[] = [];

      try {
        closePromiseB = closeBuyerCycle(buyerPrincipal, cycleDateB);

        // Aguarda closeBuyerCycle chegar ao trigger e pausar no gate
        const waitClosePausedDeadline = Date.now() + 5000;
        let closePaused = false;
        let closePausedPid: number | null = null;
        while (Date.now() < waitClosePausedDeadline) {
          const [lock] = await db<{ exists: boolean; pid: number }[]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_locks l
              JOIN pg_database d ON d.oid = l.database
              WHERE d.datname = current_database()
                AND l.locktype = 'advisory'
                AND l.classid = 888888
                AND l.objid = 2
                AND l.granted = false
            ) as exists,
            (
              SELECT l.pid FROM pg_locks l
              JOIN pg_database d ON d.oid = l.database
              WHERE d.datname = current_database()
                AND l.locktype = 'advisory'
                AND l.classid = 888888
                AND l.objid = 2
                AND l.granted = false
              LIMIT 1
            ) as pid
          `;
          if (lock?.exists) {
            closePaused = true;
            closePausedPid = lock.pid;
            addTargetBackend(targetBackendsB, await captureBackendIdentity(db, closePausedPid, "closeBuyerCycle-24B"));
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(closePaused).toBe(true);
        expect(closePausedPid).not.toBeNull();

        // Dispara persistPurchaseCost concorrentemente - garantido a encontrar a trava retida por closeBuyerCycle
        costPromiseB = persistPurchaseCost(buyerPrincipal, {
          cycleDate: cycleDateB,
          productId: prodB.id,
          cost: "75.00",
          purchased: true,
          expectedVersion: 0,
        });

        // Observa ativamente pg_locks comprovando contenção concorrente real na ordem B
        let observedLockContentionB = false;
        let holderPidB: number | null = null;
        let waiterPidB: number | null = null;

        const deadlineB = Date.now() + 5000;
        while (Date.now() < deadlineB) {
          const locks = await db<{ pid: number; granted: boolean }[]>`
            SELECT l.pid, l.granted
            FROM pg_locks l
            JOIN pg_database d ON d.oid = l.database
            WHERE d.datname = current_database()
              AND l.locktype = 'advisory'
              AND l.classid = ${BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE}
              AND l.objsubid = 2
              AND l.objid::int = hashtext(${cycleDateB}::text)
          `;
          const holder = locks.find((l) => l.granted === true);
          const waiter = locks.find((l) => l.granted === false);
          if (holder && waiter && holder.pid !== waiter.pid) {
            observedLockContentionB = true;
            holderPidB = holder.pid;
            waiterPidB = waiter.pid;
            addTargetBackend(targetBackendsB, await captureBackendIdentity(db, waiterPidB, "persistPurchaseCost-24B"));
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }

        expect(observedLockContentionB).toBe(true);
        expect(holderPidB).toBe(closePausedPid); // Comprova que closeBuyerCycle é o detentor
        expect(waiterPidB).not.toBeNull();
        expect(waiterPidB).not.toBe(holderPidB);

        // Libera o gate para permitir o fechamento commitar
        await gateClient`SELECT pg_advisory_unlock(888888, 2)`;

        const [closeRes, costErr] = await Promise.all([
          closePromiseB,
          costPromiseB.catch((err) => err),
        ]);

        expect(closeRes.success).toBe(true);
        const [cycleClosureB] = await db<{ status: string }[]>`
          SELECT status FROM purchase_cycle_buyer_closures WHERE purchase_cycle_date = ${cycleDateB}::date
        `;
        expect(cycleClosureB?.status).toBe("CLOSED");
        expect(costErr).toBeInstanceOf(CycleClosedError);

        // Comprova que o custo NÃO foi alterado no ciclo fechado
        const [persistedCostB] = await db<{ cost: string | null }[]>`
          SELECT cost FROM purchase_cycle_product_costs
          WHERE purchase_cycle_date = ${cycleDateB}::date AND product_id = ${prodB.id}::uuid
        `;
        expect(persistedCostB?.cost ?? null).toBeNull();
      } finally {
        await cleanupTestGates({
          gateClient,
          db,
          promises: [closePromiseB, costPromiseB].filter(Boolean) as Promise<unknown>[],
          targetBackends: targetBackendsB,
          triggers: [{ name: "test_wait_buyer_close_xact", table: "purchase_cycle_buyer_closures" }],
          functions: ["trg_wait_buyer_close_xact()"],
        });

        // Comprova ausência de locks residuais
        const [locksCountB] = await db<{ count: number }[]>`
          SELECT count(*)::int as count FROM pg_locks l
          JOIN pg_database d ON d.oid = l.database
          WHERE d.datname = current_database()
            AND l.locktype = 'advisory'
            AND l.classid IN (888888, ${BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE})
        `;
        expect(locksCountB.count).toBe(0);
      }
    } finally {
      await gateClient.end({ timeout: 5 }).catch(() => {});
    }
  });

  it("25. ALTA H4: closeStoreCycle exige estritamente todos os watermarks e rejeita chamadas inseguras", async () => {
    const cycleDate = "2026-11-05";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9104, 'KIWI NACIONAL', 'CX', 'UN', 45.00, true)
      RETURNING id
    `;
    const [order] = await db<{ id: string; revision: number }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id, revision
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 3.00, 9104, 'KIWI NACIONAL', 'CX')
    `;

    const ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, store.id);
    const sc = ws.storeClosures[store.id];

    // 1. Rejeita se expectedAllocationsHash for vazio ou ausente
    await expect(
      closeStoreCycle(buyerPrincipal, {
        cycleDate,
        storeId: store.id,
        expectedOrderId: sc.previewOrderId,
        expectedOrderRevision: sc.previewOrderRevision,
        expectedAllocationsHash: "",
        expectedCostsHash: sc.previewCostsHash,
      }),
    ).rejects.toThrow(AllocationDestinationConflictError);

    // 2. Rejeita se expectedCostsHash for vazio ou ausente
    await expect(
      closeStoreCycle(buyerPrincipal, {
        cycleDate,
        storeId: store.id,
        expectedOrderId: sc.previewOrderId,
        expectedOrderRevision: sc.previewOrderRevision,
        expectedAllocationsHash: sc.previewAllocationsHash,
        expectedCostsHash: "",
      }),
    ).rejects.toThrow(AllocationDestinationConflictError);

    // 3. Rejeita se expectedOrderId divergir do pedido atual
    await expect(
      closeStoreCycle(buyerPrincipal, {
        cycleDate,
        storeId: store.id,
        expectedOrderId: "00000000-0000-0000-0000-000000000099",
        expectedOrderRevision: sc.previewOrderRevision,
        expectedAllocationsHash: sc.previewAllocationsHash,
        expectedCostsHash: sc.previewCostsHash,
      }),
    ).rejects.toThrow(AllocationDestinationConflictError);

    // 4. Rejeita se expectedOrderRevision divergir da revisão atual
    await expect(
      closeStoreCycle(buyerPrincipal, {
        cycleDate,
        storeId: store.id,
        expectedOrderId: sc.previewOrderId,
        expectedOrderRevision: 99,
        expectedAllocationsHash: sc.previewAllocationsHash,
        expectedCostsHash: sc.previewCostsHash,
      }),
    ).rejects.toThrow(AllocationDestinationConflictError);

    // 5. Sucesso com todos os watermarks válidos da prévia
    const successRes = await closeStoreCycle(buyerPrincipal, {
      cycleDate,
      storeId: store.id,
      expectedOrderId: sc.previewOrderId,
      expectedOrderRevision: sc.previewOrderRevision,
      expectedAllocationsHash: sc.previewAllocationsHash,
      expectedCostsHash: sc.previewCostsHash,
    });
    expect(successRes.success).toBe(true);
  });

  it("26. ALTA H5: Precedência de Exclusividade entre exibição/lote e gravação (moderna vs legada)", async () => {
    const cycleDate = "2026-11-06";
    const [suppJeb] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('JEB DISTRIBUIDORA LTDA', '48336863000160', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;
    const [suppOutro] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Hortifruti Alternativo', '44444444000166', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    // Produto 1: flag legada JEB (exclusive_supplier=true) MAS tem exclusividade moderna ativa para 'suppOutro'
    const [prod1] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active, exclusive_supplier)
      VALUES (9105, 'PRODUTO EXCL MODERNO OUTRO', 'CX', 'UN', 20.00, true, true)
      RETURNING id
    `;
    await db`
      INSERT INTO product_suppliers (product_id, supplier_id, is_exclusive, is_primary, active)
      VALUES (${prod1.id}::uuid, ${suppOutro.id}::uuid, true, true, true)
    `;
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES (${cycleDate}::date, ${prod1.id}::uuid, 20.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // Produto 2: flag legada JEB (exclusive_supplier=true), SEM exclusividade moderna, vinculado a 'suppOutro'
    const [prod2] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active, exclusive_supplier)
      VALUES (9106, 'PRODUTO EXCL LEGADO JEB', 'CX', 'UN', 20.00, true, true)
      RETURNING id
    `;
    await db`
      INSERT INTO product_suppliers (product_id, supplier_id, is_exclusive, active)
      VALUES (${prod2.id}::uuid, ${suppOutro.id}::uuid, false, true)
    `;
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES (${cycleDate}::date, ${prod2.id}::uuid, 22.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // Consulta elegibilidade para JEB:
    // Prod 1 NÃO PODE ser elegível para JEB (porque modernamente é exclusivo de suppOutro)
    // Prod 2 DEVE ser elegível para JEB (porque é legado JEB)
    const eligibleJeb = await getSupplierEligibleProductIds(db, {
      cycleDate,
      supplierId: suppJeb.id,
    });
    expect(eligibleJeb.has(prod1.id)).toBe(false);
    expect(eligibleJeb.has(prod2.id)).toBe(true);

    // Consulta elegibilidade para 'suppOutro':
    // Prod 1 DEVE ser elegível para suppOutro (exclusividade ativa dele)
    // Prod 2 NÃO PODE ser elegível para suppOutro (pertence à JEB por regra legada)
    const eligibleOutro = await getSupplierEligibleProductIds(db, {
      cycleDate,
      supplierId: suppOutro.id,
    });
    expect(eligibleOutro.has(prod1.id)).toBe(true);
    expect(eligibleOutro.has(prod2.id)).toBe(false);
  });

  it("27. ALTA H6: Mudanças de valor, cost_is_unit ou version alteram fingerprint e invalidam conferência da loja", async () => {
    const cycleDate = "2026-11-07";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9107, 'BATATA ASTERIX', 'SC', 'KG', 15.00, true)
      RETURNING id
    `;
    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 10.00, 9107, 'BATATA ASTERIX', 'SC')
    `;

    // 1. Custo inicial: R$ 50.00, cost_is_unit=false, version=1
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, cost_is_unit, purchased, purchased_at, updated_by, version)
      VALUES (${cycleDate}::date, ${prod.id}::uuid, 50.00, false, true, now(), ${buyerPrincipal.userId}::uuid, 1)
    `;

    // Produto comprado precisa ter destinação (regra de 04/11/2026).
    const [suppAsterix] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Batatas H6', '44444444000107', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppAsterix.id,
      allocations: [{ productId: prod.id, stores: [{ storeId: store.id, destinedQuantity: "10.00" }] }],
    });

    // Fecha a loja
    await closeStoreWithPreview(buyerPrincipal, cycleDate, store.id);

    let ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, store.id);
    expect(ws.storeClosures[store.id].isStale).toBe(false);

    // 2. Altera valor de 50.00 para 60.00 mantendo purchased=true
    await db`
      UPDATE purchase_cycle_product_costs
      SET cost = 60.00, version = 2, updated_at = now()
      WHERE purchase_cycle_date = ${cycleDate}::date AND product_id = ${prod.id}::uuid
    `;

    ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, store.id);
    expect(ws.storeClosures[store.id].isStale).toBe(true);
    expect(ws.storeClosures[store.id].staleReason).toContain("Custos ou status de compra de produtos da loja foram alterados");

    // Reconferência resolve staleness
    await closeStoreWithPreview(buyerPrincipal, cycleDate, store.id);
    ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, store.id);
    expect(ws.storeClosures[store.id].isStale).toBe(false);

    // 3. Altera cost_is_unit de false para true
    await db`
      UPDATE purchase_cycle_product_costs
      SET cost_is_unit = true, version = 3, updated_at = now()
      WHERE purchase_cycle_date = ${cycleDate}::date AND product_id = ${prod.id}::uuid
    `;

    ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, store.id);
    expect(ws.storeClosures[store.id].isStale).toBe(true);

    // 4. Fechamento geral do ciclo DEVE ser rejeitado enquanto houver conferência de loja desatualizada por custos
    await expect(
      closeBuyerCycle(buyerPrincipal, cycleDate),
    ).rejects.toThrow(AllocationValidationError);

    const [closureAfterStale] = await db<{ status: string }[]>`
      SELECT status FROM purchase_cycle_buyer_closures WHERE purchase_cycle_date = ${cycleDate}::date
    `;
    expect(closureAfterStale?.status ?? "OPEN").not.toBe("CLOSED");
  });

  it("28. MÉDIA ALTA 5: Snapshot anterior fechado permanece com status e dados intactos após reabertura", async () => {
    const cycleDate = "2026-11-08";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores LIMIT 1`;
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9108, 'CEBOLA NACIONAL', 'SC', 'KG', 18.00, true)
      RETURNING id
    `;
    const [supp] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Distribuidora Cebola Dourada', '55555555000155', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    const [order] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 10.00, 9108, 'CEBOLA NACIONAL', 'SC')
    `;
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES (${cycleDate}::date, ${prod.id}::uuid, 25.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;

    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supp.id,
      allocations: [{ productId: prod.id, stores: [{ storeId: store.id, destinedQuantity: "6.00" }] }],
    });

    // 1. Fecha conferência inicial (versão 1)
    await closeStoreWithPreview(buyerPrincipal, cycleDate, store.id);

    // Salva o snapshot exato da versão 1
    const [snapV1Before] = await db<{
      id: string;
      version: number;
      status: string;
      allocations_hash: string;
      costs_hash: string;
      closed_at: string;
      closed_by: string;
      reopened_at: string | null;
      reopen_reason: string | null;
      cut_summary: unknown;
    }[]>`
      SELECT id, version, status, allocations_hash, costs_hash, closed_at::text, closed_by, reopened_at::text, reopen_reason, cut_summary
      FROM purchase_cycle_store_closures
      WHERE purchase_cycle_date = ${cycleDate}::date AND store_id = ${store.id}::uuid AND version = 1
    `;
    expect(snapV1Before.status).toBe("CLOSED");

    // 2. Reabre conferência
    await reopenStoreCycle(buyerPrincipal, {
      cycleDate,
      storeId: store.id,
      reason: "Auditoria de divergência no pedido",
    });

    // 3. Consulta novamente o registro da versão 1
    const [snapV1After] = await db<{
      id: string;
      version: number;
      status: string;
      allocations_hash: string;
      costs_hash: string;
      closed_at: string;
      closed_by: string;
      reopened_at: string | null;
      reopen_reason: string | null;
      cut_summary: unknown;
      is_current: boolean;
    }[]>`
      SELECT id, version, status, allocations_hash, costs_hash, closed_at::text, closed_by, reopened_at::text, reopen_reason, cut_summary, is_current
      FROM purchase_cycle_store_closures
      WHERE purchase_cycle_date = ${cycleDate}::date AND store_id = ${store.id}::uuid AND version = 1
    `;

    // A LINHA DA VERSÃO 1 DEVE SER RIGOROSAMENTE IMUTÁVEL!
    // status CONTINUA 'CLOSED' (não foi alterado para 'REOPENED' in-place)
    expect(snapV1After.status).toBe("CLOSED");
    expect(snapV1After.allocations_hash).toBe(snapV1Before.allocations_hash);
    expect(snapV1After.costs_hash).toBe(snapV1Before.costs_hash);
    expect(snapV1After.closed_at).toBe(snapV1Before.closed_at);
    expect(snapV1After.closed_by).toBe(snapV1Before.closed_by);
    expect(snapV1After.reopened_at).toBeNull();
    expect(snapV1After.reopen_reason).toBeNull();
    expect(snapV1After.cut_summary).toEqual(snapV1Before.cut_summary);
    expect(snapV1After.is_current).toBe(false);

    // 4. A versão 2 é o registro da reabertura
    const [snapV2] = await db<{
      version: number;
      status: string;
      reopen_reason: string;
      is_current: boolean;
    }[]>`
      SELECT version, status, reopen_reason, is_current
      FROM purchase_cycle_store_closures
      WHERE purchase_cycle_date = ${cycleDate}::date AND store_id = ${store.id}::uuid AND version = 2
    `;
    expect(snapV2.version).toBe(2);
    expect(snapV2.status).toBe("REOPENED");
    expect(snapV2.reopen_reason).toBe("Auditoria de divergência no pedido");
    expect(snapV2.is_current).toBe(true);
  });

  it("29. ALTA A1: Permite zerar destinação histórica após mudança de exclusividade, mas rejeita novas compras ou aumentos", async () => {
    const cycleDate = "2026-11-09";
    const [store] = await db<{ id: string }[]>`SELECT id FROM stores WHERE slug = 'ponta-da-fruta'`;

    // 1. Busca ou cria fornecedor JEB e fornecedor Alternativo
    let [suppJeb] = await db<{ id: string }[]>`
      SELECT id FROM suppliers WHERE tax_id = '48336863000160'
    `;
    if (!suppJeb) {
      [suppJeb] = await db<{ id: string }[]>`
        INSERT INTO suppliers (corporate_name, trade_name, tax_id, tax_id_type, tax_invoice_rule, active)
        VALUES ('JEB Distribuidora Teste A1', 'JEB A1', '48336863000160', 'CNPJ', 'STANDARD', true)
        RETURNING id
      `;
    }
    const [suppOutro] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, trade_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Hortifruti ABC Teste A1', 'ABC A1', '99999999000199', 'CNPJ', 'STANDARD', true)
      RETURNING id
    `;

    // 2. Produto COM pedido original (10 CX solicitadas)
    const [prodWithOrder] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, exclusive_supplier, active)
      VALUES (9109, 'BANANA PRATA LEGADA A1', 'CX', 'KG', 25.00, true, true)
      RETURNING id
    `;
    const [orderA1] = await db<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
      RETURNING id
    `;
    await db`
      INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
      VALUES (${orderA1.id}::uuid, ${prodWithOrder.id}::uuid, 0.00, 10.00, 9109, 'BANANA PRATA LEGADA A1', 'CX')
    `;

    // Custo marcado como comprado
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by, version)
      VALUES (${cycleDate}::date, ${prodWithOrder.id}::uuid, 40.00, true, now(), ${buyerPrincipal.userId}::uuid, 1)
    `;

    // 3. Salva destinação válida de 10 CX para JEB no ciclo
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppJeb.id,
      storeId: store.id,
      allocations: [
        {
          productId: prodWithOrder.id,
          stores: [{ storeId: store.id, destinedQuantity: "10.00" }],
        },
      ],
    });

    // Comprova que 10 CX foi persistido para JEB
    const [savedAlloc] = await db<{ destined_quantity: string }[]>`
      SELECT destined_quantity::text FROM purchase_cycle_product_allocations
      WHERE purchase_cycle_date = ${cycleDate}::date AND supplier_id = ${suppJeb.id}::uuid AND product_id = ${prodWithOrder.id}::uuid
    `;
    expect(Number(savedAlloc.destined_quantity)).toBe(10);

    // 4. Mudança comercial posterior: produto agora é exclusivo de 'suppOutro' (exclusividade moderna)
    await db`
      INSERT INTO product_suppliers (product_id, supplier_id, is_primary, is_exclusive, active)
      VALUES (${prodWithOrder.id}::uuid, ${suppOutro.id}::uuid, true, true, true)
    `;

    // 5. O produto permanece visível no workspace para JEB (pois possui alocação histórica)
    const wsJeb = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, suppJeb.id, store.id);
    const prodInWs = wsJeb.destinationData?.products.find((p) => p.productId === prodWithOrder.id);
    expect(prodInWs).toBeDefined();
    expect(prodInWs?.stores[store.id].destinedQuantity).toBe("10.00");

    // 6. Tentativa de aumentar a destinação com JEB (10 -> 15) DEVE ser rejeitada com ExclusivityViolationError
    await expect(
      saveSupplierAllocations(buyerPrincipal, {
        cycleDate,
        supplierId: suppJeb.id,
        storeId: store.id,
        allocations: [
          {
            productId: prodWithOrder.id,
            stores: [{ storeId: store.id, destinedQuantity: "15.00" }],
          },
        ],
      }),
    ).rejects.toThrow(ExclusivityViolationError);

    // 7. Correção para zero (zeragem da alocação histórica) DEVE SER PERMITIDA
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppJeb.id,
      storeId: store.id,
      allocations: [
        {
          productId: prodWithOrder.id,
          stores: [{ storeId: store.id, destinedQuantity: "0.00" }],
        },
      ],
    });

    // 8. Para produto COM pedido original, comprova que a linha física de alocação PERMANECE gravada com 0.00
    const [zeroedAlloc] = await db<{ destined_quantity: string; ordered_quantity: string }[]>`
      SELECT destined_quantity::text, ordered_quantity::text FROM purchase_cycle_product_allocations
      WHERE purchase_cycle_date = ${cycleDate}::date AND supplier_id = ${suppJeb.id}::uuid AND product_id = ${prodWithOrder.id}::uuid
    `;
    expect(zeroedAlloc).toBeDefined();
    expect(zeroedAlloc.destined_quantity).toBe("0.00");
    expect(Number(zeroedAlloc.ordered_quantity)).toBe(10);

    const wsJebZeroed = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, suppJeb.id, store.id);
    const prodInWsZeroed = wsJebZeroed.destinationData?.products.find((p) => p.productId === prodWithOrder.id);
    expect(prodInWsZeroed).toBeDefined();
    expect(prodInWsZeroed?.stores[store.id].destinedQuantity).toBe("0.00");

    // 9. Agora que a destinação está zerada, uma nova tentativa de alocação positiva para JEB (0 -> 5) é rejeitada
    await expect(
      saveSupplierAllocations(buyerPrincipal, {
        cycleDate,
        supplierId: suppJeb.id,
        storeId: store.id,
        allocations: [
          {
            productId: prodWithOrder.id,
            stores: [{ storeId: store.id, destinedQuantity: "5.00" }],
          },
        ],
      }),
    ).rejects.toThrow(ExclusivityViolationError);

    // 10. Compra de Oportunidade (SEM pedido original): comprova distinção entre zeragem física e remoção
    const [prodOpp] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, exclusive_supplier, active)
      VALUES (9119, 'MANGA TOMMY OPORTUNIDADE A1', 'CX', 'UN', 25.00, true, true)
      RETURNING id
    `;
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by, version)
      VALUES (${cycleDate}::date, ${prodOpp.id}::uuid, 35.00, true, now(), ${buyerPrincipal.userId}::uuid, 1)
    `;

    // Salva 5 CX na oportunidade para JEB
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppJeb.id,
      storeId: store.id,
      allocations: [
        {
          productId: prodOpp.id,
          stores: [{ storeId: store.id, destinedQuantity: "5.00" }],
        },
      ],
    });

    const [savedOpp] = await db<{ destined_quantity: string }[]>`
      SELECT destined_quantity::text FROM purchase_cycle_product_allocations
      WHERE purchase_cycle_date = ${cycleDate}::date AND supplier_id = ${suppJeb.id}::uuid AND product_id = ${prodOpp.id}::uuid
    `;
    expect(Number(savedOpp.destined_quantity)).toBe(5);

    // Muda exclusividade do prodOpp para suppOutro
    await db`
      INSERT INTO product_suppliers (product_id, supplier_id, is_primary, is_exclusive, active)
      VALUES (${prodOpp.id}::uuid, ${suppOutro.id}::uuid, true, true, true)
    `;

    // Zeragem de oportunidade remove a linha (pois destino = 0 e pedido = 0) mas registra evento de auditoria
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: suppJeb.id,
      storeId: store.id,
      allocations: [
        {
          productId: prodOpp.id,
          stores: [{ storeId: store.id, destinedQuantity: "0.00" }],
        },
      ],
    });

    const [zeroedOppAlloc] = await db<{ destined_quantity: string }[]>`
      SELECT destined_quantity::text FROM purchase_cycle_product_allocations
      WHERE purchase_cycle_date = ${cycleDate}::date AND supplier_id = ${suppJeb.id}::uuid AND product_id = ${prodOpp.id}::uuid
    `;
    expect(zeroedOppAlloc).toBeUndefined();

    const [auditEvent] = await db<{ action: string }[]>`
      SELECT action FROM audit_events
      WHERE action = 'ALLOCATION_ZEROED' AND (metadata->>'productId')::uuid = ${prodOpp.id}::uuid
      ORDER BY created_at DESC LIMIT 1
    `;
    expect(auditEvent?.action).toBe("ALLOCATION_ZEROED");

    // Rejeita novas compras positivas para oportunidade após zerar
    await expect(
      saveSupplierAllocations(buyerPrincipal, {
        cycleDate,
        supplierId: suppJeb.id,
        storeId: store.id,
        allocations: [
          {
            productId: prodOpp.id,
            stores: [{ storeId: store.id, destinedQuantity: "3.00" }],
          },
        ],
      }),
    ).rejects.toThrow(ExclusivityViolationError);
  });

  it("30. MÉDIA A2: Lojas criadas após a data do ciclo não são inseridas retroativamente como participantes", async () => {
    // 1. Data histórica anterior à criação de Balneário e Santa Mônica
    const historicCycle = "2025-01-03";

    const [storePonta] = await db<{ id: string; slug: string; name: string }[]>`
      SELECT id, slug, name FROM stores WHERE slug = 'ponta-da-fruta'
    `;
    const [storeBalneario] = await db<{ id: string; slug: string; name: string }[]>`
      SELECT id, slug, name FROM stores WHERE slug = 'balneario'
    `;
    const [storeSantaMonica] = await db<{ id: string; slug: string; name: string }[]>`
      SELECT id, slug, name FROM stores WHERE slug = 'santa-monica'
    `;

    // Configura datas de criação reais simulando a linha do tempo da rede
    // Ponta da Fruta existia em 2024; Balneário e Santa Mônica foram criadas meses depois (em 2025-06-01)
    await db`UPDATE stores SET created_at = '2024-12-01T10:00:00Z'::timestamptz WHERE id = ${storePonta.id}::uuid`;
    await db`UPDATE stores SET created_at = '2025-06-01T10:00:00Z'::timestamptz WHERE id IN (${storeBalneario.id}::uuid, ${storeSantaMonica.id}::uuid)`;

    try {
      const [prod] = await db<{ id: string }[]>`
        INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
        VALUES (9110, 'ABACATE HISTORICO', 'CX', 'UN', 20.00, true)
        RETURNING id
      `;

      // 2. Apenas a loja antiga (Ponta) tinha pedido no ciclo histórico
      const [order] = await db<{ id: string }[]>`
        INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
        VALUES (${historicCycle}::date, ${historicCycle}::date, now(), ${storePonta.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
        RETURNING id
      `;
      await db`
        INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
        VALUES (${order.id}::uuid, ${prod.id}::uuid, 0.00, 5.00, 9110, 'ABACATE HISTORICO', 'CX')
      `;

      // Custo marcado como comprado
      await db`
        INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by, version)
        VALUES (${historicCycle}::date, ${prod.id}::uuid, 30.00, true, now(), ${buyerPrincipal.userId}::uuid, 1)
      `;

      // Cria fornecedor e salva alocação para o produto comprado possuir destinação atribuída
      const [suppHist] = await db<{ id: string }[]>`
        INSERT INTO suppliers (corporate_name, trade_name, tax_id, tax_id_type, tax_invoice_rule, active)
        VALUES ('Fornecedor Histórico A2', 'Hist A2', '88888888000188', 'CNPJ', 'STANDARD', true)
        RETURNING id
      `;
      await db`
        INSERT INTO product_suppliers (product_id, supplier_id, is_primary, is_exclusive, active)
        VALUES (${prod.id}::uuid, ${suppHist.id}::uuid, true, false, true)
      `;
      await saveSupplierAllocations(buyerPrincipal, {
        cycleDate: historicCycle,
        supplierId: suppHist.id,
        storeId: storePonta.id,
        allocations: [
          {
            productId: prod.id,
            stores: [{ storeId: storePonta.id, destinedQuantity: "5.00" }],
          },
        ],
      });

      // 3. Executa a resolução inicial de participantes para o ciclo histórico
      const participants = await resolveParticipatingStores(db, historicCycle);

      // Deve conter APENAS a loja antiga que existia e participava na data do ciclo
      expect(participants.some((s) => s.id === storePonta.id)).toBe(true);
      expect(participants.some((s) => s.id === storeBalneario.id)).toBe(false);
      expect(participants.some((s) => s.id === storeSantaMonica.id)).toBe(false);

      // Comprova que as lojas futuras NÃO foram persistidas em purchase_cycle_participating_stores
      const futurePersisted = await db<{ store_id: string }[]>`
        SELECT store_id FROM purchase_cycle_participating_stores
        WHERE purchase_cycle_date = ${historicCycle}::date AND store_id IN (${storeBalneario.id}::uuid, ${storeSantaMonica.id}::uuid)
      `;
      expect(futurePersisted).toHaveLength(0);

      // 4. Finaliza a única loja participante legítima
      await closeStoreWithPreview(buyerPrincipal, historicCycle, storePonta.id);

      // 5. Fechamento geral do ciclo histórico é aceito com sucesso sem exigir lojas futuras
      const closeResult = await closeBuyerCycle(buyerPrincipal, historicCycle);
      expect(closeResult.success).toBe(true);
      const [closure] = await db<{ status: string }[]>`
        SELECT status FROM purchase_cycle_buyer_closures WHERE purchase_cycle_date = ${historicCycle}::date
      `;
      expect(closure?.status).toBe("CLOSED");

      // 6. Em um ciclo futuro (quando todas as 3 lojas já existem na data do ciclo):
      const futureCycle = "2026-11-10";
      const futureParticipants = await resolveParticipatingStores(db, futureCycle);
      // As lojas criadas em 2025-06-01 são reconhecidas normalmente no ciclo de 2026,
      // exceto Balneário, que está inativa (migração 0029) e não teve atividade no ciclo.
      expect(futureParticipants.some((s) => s.id === storePonta.id)).toBe(true);
      expect(futureParticipants.some((s) => s.id === storeBalneario.id)).toBe(false);
      expect(futureParticipants.some((s) => s.id === storeSantaMonica.id)).toBe(true);
    } finally {
      // Restaura created_at para data compatível com todos os ciclos de teste
      await db`UPDATE stores SET created_at = '2024-12-01T10:00:00Z'::timestamptz WHERE id IN (${storePonta.id}::uuid, ${storeBalneario.id}::uuid, ${storeSantaMonica.id}::uuid)`;
    }
  });

  it("31. ALTA F1: Leitura repetida de ciclo fechado NUNCA apaga participante persistida (não-destrutividade)", async () => {
    const cycleClosed = "2025-02-15";
    const [storePonta] = await db<{ id: string }[]>`SELECT id FROM stores WHERE slug = 'ponta-da-fruta'`;
    const [storeBalneario] = await db<{ id: string }[]>`SELECT id FROM stores WHERE slug = 'balneario'`;

    // Loja Balneário cadastrada com created_at posterior à data do ciclo (caso de importação/cadastro tardio)
    await db`UPDATE stores SET created_at = '2025-06-01T10:00:00Z'::timestamptz WHERE id = ${storeBalneario.id}::uuid`;

    try {
      // Pedido cancelado presente no ciclo para Balneário
      await db`
        INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, cancelled_at, submitted_by)
        VALUES (${cycleClosed}::date, ${cycleClosed}::date, now(), ${storeBalneario.id}::uuid, 1, now(), now(), ${buyerPrincipal.userId}::uuid)
      `;

      // Persiste explicitamente ambas as lojas em purchase_cycle_participating_stores
      await db`
        INSERT INTO purchase_cycle_participating_stores (purchase_cycle_date, store_id)
        VALUES
          (${cycleClosed}::date, ${storePonta.id}::uuid),
          (${cycleClosed}::date, ${storeBalneario.id}::uuid)
        ON CONFLICT DO NOTHING
      `;

      // Ciclo geral marcado como CLOSED
      await db`
        INSERT INTO purchase_cycle_buyer_closures (purchase_cycle_date, status, closed_at, closed_by)
        VALUES (${cycleClosed}::date, 'CLOSED', now(), ${buyerPrincipal.userId}::uuid)
        ON CONFLICT (purchase_cycle_date) DO UPDATE SET status = 'CLOSED'
      `;

      // Snapshot antes das leituras
      const beforeReads = await db<{ store_id: string }[]>`
        SELECT store_id FROM purchase_cycle_participating_stores
        WHERE purchase_cycle_date = ${cycleClosed}::date
        ORDER BY store_id
      `;
      expect(beforeReads).toHaveLength(2);

      // Executa 5 leituras seguidas do workspace (simulando navegação real de comprador)
      for (let i = 0; i < 5; i++) {
        const ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleClosed, null, storeBalneario.id);
        expect(ws.stores.some((s) => s.id === storeBalneario.id)).toBe(true);
        expect(ws.stores.some((s) => s.id === storePonta.id)).toBe(true);
      }

      // Snapshot após 5 leituras: rigorosamente idêntico, NENHUMA linha foi apagada
      const afterReads = await db<{ store_id: string }[]>`
        SELECT store_id FROM purchase_cycle_participating_stores
        WHERE purchase_cycle_date = ${cycleClosed}::date
        ORDER BY store_id
      `;
      expect(afterReads).toHaveLength(2);
      expect(afterReads.map((r) => r.store_id)).toEqual(beforeReads.map((r) => r.store_id));
    } finally {
      await db`UPDATE stores SET created_at = '2024-12-01T10:00:00Z'::timestamptz WHERE id = ${storeBalneario.id}::uuid`;
    }
  });

  it("32. MÉDIA F2: Ciclo legado anterior à criação de qualquer loja e sem atividade retorna [] sem inventar lojas", async () => {
    const cycle2020 = "2020-01-10";

    // Todas as lojas foram criadas a partir de 2024
    // Nenhuma atividade existe em 2020
    const participants = await resolveParticipatingStores(db, cycle2020);

    // Deve retornar conjunto vazio sem inventar lojas futuras
    expect(participants).toEqual([]);

    // Comprova que nada foi gravado no banco de dados
    const persisted = await db<{ store_id: string }[]>`
      SELECT store_id FROM purchase_cycle_participating_stores
      WHERE purchase_cycle_date = ${cycle2020}::date
    `;
    expect(persisted).toHaveLength(0);

    // Consulta subsequente continua retornando vazio de forma consistente
    const participantsAgain = await resolveParticipatingStores(db, cycle2020);
    expect(participantsAgain).toEqual([]);
  });

  it("33. ALTA F1: Participante persistida com pedido cancelado / sem positivo permanece participante e bloqueia fechamento geral", async () => {
    const cycleDate = "2026-11-20";
    const [storePonta] = await db<{ id: string }[]>`SELECT id FROM stores WHERE slug = 'ponta-da-fruta'`;
    const [storeBalneario] = await db<{ id: string }[]>`SELECT id FROM stores WHERE slug = 'balneario'`;

    // Pedido cancelado para Balneário
    await db`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, cancelled_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${storeBalneario.id}::uuid, 1, now(), now(), ${buyerPrincipal.userId}::uuid)
    `;

    // Ambas são gravadas como participantes persistidas
    await db`
      INSERT INTO purchase_cycle_participating_stores (purchase_cycle_date, store_id)
      VALUES
        (${cycleDate}::date, ${storePonta.id}::uuid),
        (${cycleDate}::date, ${storeBalneario.id}::uuid)
      ON CONFLICT DO NOTHING
    `;

    // Apenas Ponta fecha sua conferência
    await closeStoreWithPreview(buyerPrincipal, cycleDate, storePonta.id);

    // Tentar fechar o ciclo geral DEVE falhar porque Balneário é participante e não foi conferida
    await expect(closeBuyerCycle(buyerPrincipal, cycleDate)).rejects.toThrow(AllocationValidationError);

    // Comprova que Balneário NÃO foi expurgada da lista de participantes persistidas
    const persisted = await db<{ store_id: string }[]>`
      SELECT store_id FROM purchase_cycle_participating_stores
      WHERE purchase_cycle_date = ${cycleDate}::date AND store_id = ${storeBalneario.id}::uuid
    `;
    expect(persisted).toHaveLength(1);
  });

  it("34. Ciclo aberto com atividade tardia reconcilia participantes sem remover existentes", async () => {
    const cycleDate = "2026-11-21";
    const [storePonta] = await db<{ id: string }[]>`SELECT id FROM stores WHERE slug = 'ponta-da-fruta'`;
    const [storeSantaMonica] = await db<{ id: string }[]>`SELECT id FROM stores WHERE slug = 'santa-monica'`;

    // Inicialmente, apenas Ponta é participante
    await db`
      INSERT INTO purchase_cycle_participating_stores (purchase_cycle_date, store_id)
      VALUES (${cycleDate}::date, ${storePonta.id}::uuid)
      ON CONFLICT DO NOTHING
    `;

    const initial = await resolveParticipatingStores(db, cycleDate);
    expect(initial).toHaveLength(1);
    expect(initial[0].id).toBe(storePonta.id);

    // Atividade posterior legítima ocorre para Santa Mônica (pedido submetido tardiamente)
    await db`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${storeSantaMonica.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
    `;

    // Nova resolução reconcilia Santa Mônica dinamicamente sem remover Ponta
    const reconciled = await resolveParticipatingStores(db, cycleDate);
    expect(reconciled.some((s) => s.id === storePonta.id)).toBe(true);
    expect(reconciled.some((s) => s.id === storeSantaMonica.id)).toBe(true);

    const persisted = await db<{ store_id: string }[]>`
      SELECT store_id FROM purchase_cycle_participating_stores
      WHERE purchase_cycle_date = ${cycleDate}::date
    `;
    expect(persisted).toHaveLength(2);
  });

  it("35. Loja inativada após a data do ciclo é preservada como participante histórica na leitura e fechamento", async () => {
    const cycleDate = "2025-05-10";
    const [storeSantaMonica] = await db<{ id: string }[]>`SELECT id FROM stores WHERE slug = 'santa-monica'`;

    // Persiste como participante no ciclo histórico
    await db`
      INSERT INTO purchase_cycle_participating_stores (purchase_cycle_date, store_id)
      VALUES (${cycleDate}::date, ${storeSantaMonica.id}::uuid)
      ON CONFLICT DO NOTHING
    `;

    // Posteriormente à data do ciclo, a loja é inativada no cadastro geral
    await db`UPDATE stores SET active = false WHERE id = ${storeSantaMonica.id}::uuid`;

    try {
      // Leitura do workspace no ciclo histórico DEVE continuar reconhecendo Santa Mônica
      const ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, storeSantaMonica.id);
      expect(ws.stores.some((s) => s.id === storeSantaMonica.id)).toBe(true);

      // Comprova que permanece no banco
      const persisted = await db<{ store_id: string }[]>`
        SELECT store_id FROM purchase_cycle_participating_stores
        WHERE purchase_cycle_date = ${cycleDate}::date AND store_id = ${storeSantaMonica.id}::uuid
      `;
      expect(persisted).toHaveLength(1);
    } finally {
      // Reativa a loja
      await db`UPDATE stores SET active = true WHERE id = ${storeSantaMonica.id}::uuid`;
    }
  });

  it("36. F1: Concorrência Fechamento vs Reconciliação (Fechamento vence e bloqueia inclusão posterior)", async () => {
    const cycleDate = "2026-11-25";
    const [storePonta] = await db<{ id: string }[]>`SELECT id FROM stores WHERE slug = 'ponta-da-fruta'`;
    const [storeBalneario] = await db<{ id: string }[]>`SELECT id FROM stores WHERE slug = 'balneario'`;

    // Inicialmente, apenas Ponta da Fruta é participante e é conferida
    await db`
      INSERT INTO purchase_cycle_participating_stores (purchase_cycle_date, store_id)
      VALUES (${cycleDate}::date, ${storePonta.id}::uuid)
      ON CONFLICT DO NOTHING
    `;
    await closeStoreWithPreview(buyerPrincipal, cycleDate, storePonta.id);

    const gateClient = postgres(testDatabaseUrl, { max: 1 });
    try {
      await gateClient`SELECT pg_advisory_lock(888888, 36)`;

      await db.unsafe(`
        CREATE OR REPLACE FUNCTION trg_gate_close_f1() RETURNS trigger AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(888888, 36);
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;

        DROP TRIGGER IF EXISTS test_gate_close_f1 ON purchase_cycle_buyer_closures;
        CREATE TRIGGER test_gate_close_f1
        BEFORE INSERT OR UPDATE ON purchase_cycle_buyer_closures
        FOR EACH ROW EXECUTE FUNCTION trg_gate_close_f1();
      `);

      let closePromise: ReturnType<typeof closeBuyerCycle> | null = null;
      let readPromise: ReturnType<typeof readBuyerAllocationWorkspace> | null = null;
      const targetBackends36: TargetBackendIdentity[] = [];

      try {
        // Dispara fechamento - válido para Ponta da Fruta
        closePromise = closeBuyerCycle(buyerPrincipal, cycleDate);

        // Aguarda closeBuyerCycle segurar o lock do ciclo e pausar no gate
        const waitPausedDeadline = Date.now() + 5000;
        let closePaused = false;
        let closePausedPid: number | null = null;
        while (Date.now() < waitPausedDeadline) {
          const [lock] = await db<{ exists: boolean; pid: number }[]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_locks l
              JOIN pg_database d ON d.oid = l.database
              WHERE d.datname = current_database()
                AND l.locktype = 'advisory'
                AND l.classid = 888888
                AND l.objid = 36
                AND l.granted = false
            ) as exists,
            (
              SELECT l.pid FROM pg_locks l
              JOIN pg_database d ON d.oid = l.database
              WHERE d.datname = current_database()
                AND l.locktype = 'advisory'
                AND l.classid = 888888
                AND l.objid = 36
                AND l.granted = false
              LIMIT 1
            ) as pid
          `;
          if (lock?.exists) {
            closePaused = true;
            closePausedPid = lock.pid;
            addTargetBackend(targetBackends36, await captureBackendIdentity(db, closePausedPid, "closeBuyerCycle-36"));
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(closePaused).toBe(true);
        expect(closePausedPid).not.toBeNull();

        // Enquanto o fechamento está pausado segurando a trava exclusiva do ciclo,
        // atividade tardia é registrada para Balneário
        await db`
          INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
          VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${storeBalneario.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
        `;

        // Dispara leitura/reconciliação concorrente (que vê lateActiveStores e tenta adquirir a trava do ciclo)
        readPromise = readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, storePonta.id);

        // Comprova em pg_locks que a reconciliação está BLOQUEADA no lock do ciclo
        let observedLockContention = false;
        let holderPid: number | null = null;
        let waiterPid: number | null = null;
        const deadlineLocks = Date.now() + 5000;
        while (Date.now() < deadlineLocks) {
          const locks = await db<{ pid: number; granted: boolean }[]>`
            SELECT l.pid, l.granted
            FROM pg_locks l
            JOIN pg_database d ON d.oid = l.database
            WHERE d.datname = current_database()
              AND l.locktype = 'advisory'
              AND l.classid = ${BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE}
              AND l.objsubid = 2
              AND l.objid::int = hashtext(${cycleDate}::text)
          `;
          const holder = locks.find((l) => l.granted === true);
          const waiter = locks.find((l) => l.granted === false);
          if (holder && waiter && holder.pid !== waiter.pid) {
            observedLockContention = true;
            holderPid = holder.pid;
            waiterPid = waiter.pid;
            addTargetBackend(targetBackends36, await captureBackendIdentity(db, waiterPid, "readBuyerAllocationWorkspace-36"));
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(observedLockContention).toBe(true);
        expect(holderPid).toBe(closePausedPid); // Comprova que closeBuyerCycle é o detentor
        expect(waiterPid).not.toBeNull();
        expect(waiterPid).not.toBe(holderPid);

        // Libera gate do fechamento
        await gateClient`SELECT pg_advisory_unlock(888888, 36)`;

        const [closeRes, wsRes] = await Promise.all([
          closePromise,
          readPromise,
        ]);

        expect(closeRes.success).toBe(true);
        expect(wsRes.stores.map((s) => s.id)).toEqual([storePonta.id]);

        // Estado do ciclo no banco DEVE ser CLOSED
        const [cycleClosure] = await db<{ status: string }[]>`
          SELECT status FROM purchase_cycle_buyer_closures WHERE purchase_cycle_date = ${cycleDate}::date
        `;
        expect(cycleClosure.status).toBe("CLOSED");

        // Participantes no banco DEVE permanecer estritamente 1 (apenas Ponta da Fruta)
        // Balneário NÃO pode ter sido inserida após o fechamento
        const finalParticipants = await db<{ store_id: string }[]>`
          SELECT store_id FROM purchase_cycle_participating_stores WHERE purchase_cycle_date = ${cycleDate}::date
        `;
        expect(finalParticipants).toHaveLength(1);
        expect(finalParticipants[0].store_id).toBe(storePonta.id);

        // Conferências no banco DEVE permanecer 1
        const finalStoreClosures = await db<{ store_id: string }[]>`
          SELECT store_id FROM purchase_cycle_store_closures WHERE purchase_cycle_date = ${cycleDate}::date AND is_current = true
        `;
        expect(finalStoreClosures).toHaveLength(1);
        expect(finalStoreClosures[0].store_id).toBe(storePonta.id);
      } finally {
        await cleanupTestGates({
          gateClient,
          db,
          promises: [closePromise, readPromise].filter(Boolean) as Promise<unknown>[],
          targetBackends: targetBackends36,
          triggers: [{ name: "test_gate_close_f1", table: "purchase_cycle_buyer_closures" }],
          functions: ["trg_gate_close_f1()"],
        });

        // Comprova ausência de locks residuais
        const [locksCount36] = await db<{ count: number }[]>`
          SELECT count(*)::int as count FROM pg_locks l
          JOIN pg_database d ON d.oid = l.database
          WHERE d.datname = current_database()
            AND l.locktype = 'advisory'
            AND l.classid IN (888888, ${BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE})
        `;
        expect(locksCount36.count).toBe(0);
      }
    } finally {
      await gateClient.end({ timeout: 5 }).catch(() => {});
    }
  });

  it("37. F1: Concorrência Reconciliação vs Fechamento (Reconciliação vence e impede fechamento incompleto)", async () => {
    const cycleDate = "2026-11-26";
    const [storePonta] = await db<{ id: string }[]>`SELECT id FROM stores WHERE slug = 'ponta-da-fruta'`;
    const [storeBalneario] = await db<{ id: string }[]>`SELECT id FROM stores WHERE slug = 'balneario'`;

    // Inicialmente, Ponta da Fruta é participante e conferida
    await db`
      INSERT INTO purchase_cycle_participating_stores (purchase_cycle_date, store_id)
      VALUES (${cycleDate}::date, ${storePonta.id}::uuid)
      ON CONFLICT DO NOTHING
    `;
    await closeStoreWithPreview(buyerPrincipal, cycleDate, storePonta.id);

    // Atividade posterior legítima para Balneário
    await db`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${storeBalneario.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
    `;

    const gateClient = postgres(testDatabaseUrl, { max: 1 });
    try {
      await gateClient`SELECT pg_advisory_lock(888888, 37)`;

      // Trigger na inserção de participantes retém a transação de reconciliação
      await db.unsafe(`
        CREATE OR REPLACE FUNCTION trg_gate_reconcile_f1() RETURNS trigger AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(888888, 37);
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;

        DROP TRIGGER IF EXISTS test_gate_reconcile_f1 ON purchase_cycle_participating_stores;
        CREATE TRIGGER test_gate_reconcile_f1
        BEFORE INSERT ON purchase_cycle_participating_stores
        FOR EACH ROW EXECUTE FUNCTION trg_gate_reconcile_f1();
      `);

      let readPromise: ReturnType<typeof readBuyerAllocationWorkspace> | null = null;
      let closePromise: ReturnType<typeof closeBuyerCycle> | null = null;
      const targetBackends37: TargetBackendIdentity[] = [];

      try {
        // Dispara reconciliação (leitura do workspace)
        readPromise = readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, storePonta.id);

        // Aguarda reconciliação chegar ao trigger de inserção
        const waitPausedDeadline = Date.now() + 5000;
        let reconcilePaused = false;
        let reconcilePausedPid: number | null = null;
        while (Date.now() < waitPausedDeadline) {
          const [lock] = await db<{ exists: boolean; pid: number }[]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_locks l
              JOIN pg_database d ON d.oid = l.database
              WHERE d.datname = current_database()
                AND l.locktype = 'advisory'
                AND l.classid = 888888
                AND l.objid = 37
                AND l.granted = false
            ) as exists,
            (
              SELECT l.pid FROM pg_locks l
              JOIN pg_database d ON d.oid = l.database
              WHERE d.datname = current_database()
                AND l.locktype = 'advisory'
                AND l.classid = 888888
                AND l.objid = 37
                AND l.granted = false
              LIMIT 1
            ) as pid
          `;
          if (lock?.exists) {
            reconcilePaused = true;
            reconcilePausedPid = lock.pid;
            addTargetBackend(targetBackends37, await captureBackendIdentity(db, reconcilePausedPid, "readBuyerAllocationWorkspace-37"));
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(reconcilePaused).toBe(true);
        expect(reconcilePausedPid).not.toBeNull();

        // Dispara closeBuyerCycle concorrentemente - que deve bloquear aguardando a reconciliação
        closePromise = closeBuyerCycle(buyerPrincipal, cycleDate);

        // Observa em pg_locks que closeBuyerCycle está BLOQUEADO na trava do ciclo
        let observedLockContention = false;
        let holderPid: number | null = null;
        let waiterPid: number | null = null;
        const deadlineLocks = Date.now() + 5000;
        while (Date.now() < deadlineLocks) {
          const locks = await db<{ pid: number; granted: boolean }[]>`
            SELECT l.pid, l.granted
            FROM pg_locks l
            JOIN pg_database d ON d.oid = l.database
            WHERE d.datname = current_database()
              AND l.locktype = 'advisory'
              AND l.classid = ${BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE}
              AND l.objsubid = 2
              AND l.objid::int = hashtext(${cycleDate}::text)
          `;
          const holder = locks.find((l) => l.granted === true);
          const waiter = locks.find((l) => l.granted === false);
          if (holder && waiter && holder.pid !== waiter.pid) {
            observedLockContention = true;
            holderPid = holder.pid;
            waiterPid = waiter.pid;
            addTargetBackend(targetBackends37, await captureBackendIdentity(db, waiterPid, "closeBuyerCycle-37"));
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(observedLockContention).toBe(true);
        expect(holderPid).toBe(reconcilePausedPid); // Comprova que resolveParticipatingStores é o detentor
        expect(waiterPid).not.toBeNull();
        expect(waiterPid).not.toBe(holderPid);

        // Libera gate da reconciliação
        await gateClient`SELECT pg_advisory_unlock(888888, 37)`;

        const [wsRes, closeErr] = await Promise.all([
          readPromise,
          closePromise.catch((err) => err),
        ]);

        expect(wsRes.stores.some((s) => s.id === storeBalneario.id)).toBe(true);

        // closeBuyerCycle DEVE ser rejeitado com AllocationValidationError informando Balneário pendente
        expect(closeErr).toBeInstanceOf(AllocationValidationError);
        expect(closeErr.message).toMatch(/lojas pendentes de conferência: MultiShow Balneário|Balneário/);

        // Ciclo continua aberto no banco
        const [cycleClosure] = await db<{ status: string }[]>`
          SELECT status FROM purchase_cycle_buyer_closures WHERE purchase_cycle_date = ${cycleDate}::date
        `;
        expect(cycleClosure?.status ?? "OPEN").not.toBe("CLOSED");

        // Participantes no banco agora contém 2 lojas
        const finalParticipants = await db<{ store_id: string }[]>`
          SELECT store_id FROM purchase_cycle_participating_stores WHERE purchase_cycle_date = ${cycleDate}::date
        `;
        expect(finalParticipants).toHaveLength(2);
      } finally {
        await cleanupTestGates({
          gateClient,
          db,
          promises: [readPromise, closePromise].filter(Boolean) as Promise<unknown>[],
          targetBackends: targetBackends37,
          triggers: [{ name: "test_gate_reconcile_f1", table: "purchase_cycle_participating_stores" }],
          functions: ["trg_gate_reconcile_f1()"],
        });

        // Comprova ausência de locks residuais
        const [locksCount37] = await db<{ count: number }[]>`
          SELECT count(*)::int as count FROM pg_locks l
          JOIN pg_database d ON d.oid = l.database
          WHERE d.datname = current_database()
            AND l.locktype = 'advisory'
            AND l.classid IN (888888, ${BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE})
        `;
        expect(locksCount37.count).toBe(0);
      }
    } finally {
      await gateClient.end({ timeout: 5 }).catch(() => {});
    }
  });

  it("38. F1: Ciclo legado fechado sem snapshot (0 participantes) não sofre mutação após leituras", async () => {
    const cycleLegacyClosed = "2024-01-08";

    // Ciclo legado fechado sem nenhum registro em purchase_cycle_participating_stores
    await db`
      INSERT INTO purchase_cycle_buyer_closures (purchase_cycle_date, closed_at, closed_by, status)
      VALUES (${cycleLegacyClosed}::date, now(), ${buyerPrincipal.userId}::uuid, 'CLOSED')
      ON CONFLICT (purchase_cycle_date) DO UPDATE SET status = 'CLOSED'
    `;

    const beforeCount = await db<{ count: string }[]>`
      SELECT count(*)::text as count FROM purchase_cycle_participating_stores
      WHERE purchase_cycle_date = ${cycleLegacyClosed}::date
    `;
    expect(beforeCount[0].count).toBe("0");

    // 3 leituras consecutivas do workspace e do repository
    await resolveParticipatingStores(db, cycleLegacyClosed);
    await readBuyerAllocationWorkspace(buyerPrincipal, cycleLegacyClosed);
    await readBuyerAllocationWorkspace(buyerPrincipal, cycleLegacyClosed);

    const afterCount = await db<{ count: string }[]>`
      SELECT count(*)::text as count FROM purchase_cycle_participating_stores
      WHERE purchase_cycle_date = ${cycleLegacyClosed}::date
    `;
    expect(afterCount[0].count).toBe("0");
  });

  it("39. F2: Ciclo antigo sem participantes identificadas bloqueia fechamento no domínio e no repository", async () => {
    const cycle2020 = "2020-01-15";

    // Workspace retorna canClose = false e motivo em missingStores
    const ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycle2020);
    expect(ws.closure.canClose).toBe(false);
    expect(ws.closure.missingStores?.length).toBeGreaterThan(0);
    expect(ws.closure.missingStores?.[0].name).toContain("Nenhuma loja participante");

    // Tentativa direta de fechamento via closeBuyerCycle é rejeitada com AllocationValidationError
    await expect(closeBuyerCycle(buyerPrincipal, cycle2020)).rejects.toThrow(AllocationValidationError);
    await expect(closeBuyerCycle(buyerPrincipal, cycle2020)).rejects.toThrow(
      /nenhuma loja participante identificada/i,
    );

    // Banco de dados permanece sem fechamento
    const [closure] = await db<{ status: string }[]>`
      SELECT status FROM purchase_cycle_buyer_closures WHERE purchase_cycle_date = ${cycle2020}::date
    `;
    expect(closure).toBeUndefined();
  });

  it("40. F3 Regressão: Limpeza segura e determinística após falha forçada durante retenção no gate", async () => {
    const cycleDate = "2026-11-20";
    const [prod] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9140, 'MELÃO REI 40', 'CX', 'UN', 20.00, true)
      RETURNING id
    `;
    const stores = await resolveParticipatingStores(db, cycleDate);
    for (const st of stores) {
      await closeStoreWithPreview(buyerPrincipal, cycleDate, st.id);
    }

    const gateClient = postgres(testDatabaseUrl, { max: 1 });
    let costPromise: Promise<unknown> | null = null;
    let closePromise: Promise<unknown> | null = null;
    let injectedError: Error | null = null;
    let cleanupDurationMs = 0;
    const targetBackends40: TargetBackendIdentity[] = [];

    try {
      // 1. Configura gate determinístico 888888, 40
      await gateClient`SELECT pg_advisory_lock(888888, 40)`;

      await db.unsafe(`
        CREATE OR REPLACE FUNCTION trg_wait_forced_failure() RETURNS trigger AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(888888, 40);
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;

        DROP TRIGGER IF EXISTS test_wait_forced_failure ON purchase_cycle_product_costs;
        CREATE TRIGGER test_wait_forced_failure
        BEFORE INSERT OR UPDATE ON purchase_cycle_product_costs
        FOR EACH ROW EXECUTE FUNCTION trg_wait_forced_failure();
      `);

      // 2. Dispara persistPurchaseCost que fica retido no gate dentro da transação
      costPromise = persistPurchaseCost(buyerPrincipal, {
        cycleDate,
        productId: prod.id,
        cost: "55.00",
        purchased: true,
        expectedVersion: 0,
      });

      // Aguarda persistPurchaseCost chegar ao trigger e pausar no gate
      const waitCostPausedDeadline = Date.now() + 5000;
      let costPaused = false;
      let costPausedPid: number | null = null;
      while (Date.now() < waitCostPausedDeadline) {
        const [lock] = await db<{ exists: boolean; pid: number }[]>`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks l
            JOIN pg_database d ON d.oid = l.database
            WHERE d.datname = current_database()
              AND l.locktype = 'advisory'
              AND l.classid = 888888
              AND l.objid = 40
              AND l.granted = false
          ) as exists,
          (
            SELECT l.pid FROM pg_locks l
            JOIN pg_database d ON d.oid = l.database
            WHERE d.datname = current_database()
              AND l.locktype = 'advisory'
              AND l.classid = 888888
              AND l.objid = 40
              AND l.granted = false
            LIMIT 1
          ) as pid
        `;
        if (lock?.exists) {
          costPaused = true;
          costPausedPid = lock.pid;
          addTargetBackend(targetBackends40, await captureBackendIdentity(db, costPausedPid, "persistPurchaseCost-40"));
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(costPaused).toBe(true);
      expect(costPausedPid).not.toBeNull();

      // 3. Dispara closeBuyerCycle que fica bloqueado esperando o lock do ciclo (424242)
      closePromise = closeBuyerCycle(buyerPrincipal, cycleDate);

      // Aguarda contenção observável no lock do ciclo
      const deadlineWait = Date.now() + 5000;
      let contentionObserved = false;
      while (Date.now() < deadlineWait) {
        const locks = await db<{ pid: number; granted: boolean }[]>`
          SELECT l.pid, l.granted
          FROM pg_locks l
          JOIN pg_database d ON d.oid = l.database
          WHERE d.datname = current_database()
            AND l.locktype = 'advisory'
            AND l.classid = ${BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE}
            AND l.objsubid = 2
            AND l.objid::int = hashtext(${cycleDate}::text)
        `;
        const waiter = locks.find((l) => l.granted === false);
        if (locks.some((l) => l.granted === true) && waiter) {
          contentionObserved = true;
          addTargetBackend(targetBackends40, await captureBackendIdentity(db, waiter.pid, "closeBuyerCycle-40"));
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(contentionObserved).toBe(true);

      // 4. INJEÇÃO CONTROLADA DE FALHA:
      // Simula uma falha / asserção incorreta enquanto o gate e as transações estão ativamente retidas
      try {
        throw new Error("FALHA_INJETADA_ENQUANTO_PRESO_NO_GATE");
      } catch (err: unknown) {
        if (err instanceof Error) {
          injectedError = err;
        }
        throw err; // Re-lança para que o fluxo salte diretamente para o finally
      }
    } catch (testErr: unknown) {
      // Captura o erro no nível do teste para comprovar preservação da falha original
      expect(testErr).toBeInstanceOf(Error);
      expect((testErr as Error).message).toBe("FALHA_INJETADA_ENQUANTO_PRESO_NO_GATE");
    } finally {
      const cleanupStart = Date.now();
      // 5. Executa a rotina de cleanup com a ordem rigorosamente corrigida e lista explícita de alvos
      await cleanupTestGates({
        gateClient,
        db,
        promises: [costPromise, closePromise].filter(Boolean) as Promise<unknown>[],
        targetBackends: targetBackends40,
        triggers: [{ name: "test_wait_forced_failure", table: "purchase_cycle_product_costs" }],
        functions: ["trg_wait_forced_failure()"],
        timeoutMs: 4000,
      });
      await gateClient.end({ timeout: 5 }).catch(() => {});
      cleanupDurationMs = Date.now() - cleanupStart;
    }

    // A) O teste e o cleanup terminam dentro de prazo estrito e limitado (sem travamento no DROP TRIGGER)
    expect(cleanupDurationMs).toBeLessThan(3500);

    // B) A falha original do teste continua identificável e foi capturada
    expect(injectedError).not.toBeNull();
    expect(injectedError!.message).toBe("FALHA_INJETADA_ENQUANTO_PRESO_NO_GATE");

    // C) Não restam gates, sessões ou advisory locks bloqueados no PostgreSQL
    const remainingLocks = await db<{ count: number }[]>`
      SELECT count(*)::int as count FROM pg_locks l
      JOIN pg_database d ON d.oid = l.database
      WHERE d.datname = current_database()
        AND l.locktype = 'advisory'
        AND l.classid IN (888888, ${BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE})
    `;
    expect(remainingLocks[0].count).toBe(0);

    // D) Triggers e funções temporárias foram removidos com sucesso
    const remainingTriggers = await db<{ count: number }[]>`
      SELECT count(*)::int as count FROM pg_trigger WHERE tgname = 'test_wait_forced_failure'
    `;
    expect(remainingTriggers[0].count).toBe(0);

    // E) Uma execução posterior não herda estado residual e executa imediatamente sem lock
    const postCleanupCost = await persistPurchaseCost(buyerPrincipal, {
      cycleDate,
      productId: prod.id,
      cost: "88.00",
      purchased: true,
      expectedVersion: 1, // version incrementada após o commit anterior ter sido drenado
    });
    expect(postCleanupCost.cost).toBe("88.00");
  });

  it("41. F3 Regressão: Isolamento estrito de cancelamento/terminação com sentinela real em timeout forçado", async () => {
    // 1. Cria conexão sentinela alheia ao cenário no mesmo banco descartável e mesmo usuário
    const sentinelClient = postgres(testDatabaseUrl, { max: 1 });
    const sentinelIdentity = await getClientBackendIdentity(sentinelClient, "sentinel-foreign");
    expect(sentinelIdentity).not.toBeNull();
    expect(sentinelIdentity!.pid).toBeGreaterThan(0);

    // 2. Inicia consulta sentinela ativa com texto que propositalmente conteria termos coincidentes
    // com buscas textuais antigas (/* purchase_cycle unrelated control query pg_advisory */)
    // O uso de .execute() força o envio imediato da consulta ao socket TCP do PostgreSQL.
    const sentinelPromise = sentinelClient.unsafe(`
      SELECT pg_sleep(3) as sleep_result /* purchase_cycle unrelated control query pg_advisory */
    `).execute();

    // Aguarda a sentinela estar efetivamente ativa em pg_stat_activity
    let sentinelObserved = false;
    const sentinelDeadline = Date.now() + 3000;
    while (Date.now() < sentinelDeadline) {
      const [act] = await db<{ is_active: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database()
            AND pid = ${sentinelIdentity!.pid}
            AND state = 'active'
        ) as is_active
      `;
      if (act?.is_active) {
        sentinelObserved = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sentinelObserved).toBe(true);

    // 3. Cria conexão dedicada pertencente ao cenário de teste
    const scenarioWorker = postgres(testDatabaseUrl, { max: 1 });
    const scenarioIdentity = await getClientBackendIdentity(scenarioWorker, "scenario-target-worker");
    expect(scenarioIdentity).not.toBeNull();
    expect(scenarioIdentity!.pid).toBeGreaterThan(0);
    expect(scenarioIdentity!.pid).not.toBe(sentinelIdentity!.pid);

    // Dispara consulta bloqueante/longa no backend do cenário com .execute() imediato
    const scenarioPromise = scenarioWorker.unsafe(`
      SELECT pg_sleep(15) as scenario_sleep /* scenario worker query */
    `).execute();

    // Aguarda o worker do cenário estar ativo em pg_stat_activity
    let scenarioObserved = false;
    const scenarioDeadline = Date.now() + 3000;
    while (Date.now() < scenarioDeadline) {
      const [act] = await db<{ is_active: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database()
            AND pid = ${scenarioIdentity!.pid}
            AND state = 'active'
        ) as is_active
      `;
      if (act?.is_active) {
        scenarioObserved = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(scenarioObserved).toBe(true);

    // 4. Lista explícita de alvos autorizados para este cenário
    const scenarioTargetBackends: TargetBackendIdentity[] = [scenarioIdentity!];

    // Comprova que a sentinela NUNCA está na lista de alvos autorizados
    expect(scenarioTargetBackends.some((t) => t.pid === sentinelIdentity!.pid)).toBe(false);

    // 5. EXERCITA O CAMINHO DE EMERGÊNCIA/TIMEOUT DO CLEANUP:
    // Passamos timeoutMs reduzido (150ms) para forçar deterministicamente o branch de cancelamento/terminação
    const cleanupStart = Date.now();
    await cleanupTestGates({
      gateClient: null,
      db,
      promises: [scenarioPromise],
      targetBackends: scenarioTargetBackends,
      timeoutMs: 150,
    });
    const cleanupDurationMs = Date.now() - cleanupStart;

    // Cleanup conclui rapidamente dentro do timeout limitado
    expect(cleanupDurationMs).toBeLessThan(3500);

    // 6. COMPROVAÇÃO DO ISOLAMENTO E PRESERVAÇÃO DA SENTINELA:
    // A) A consulta ativa da sentinela NÃO foi cancelada nem terminada
    const sentinelResult = await sentinelPromise;
    expect(sentinelResult).toBeDefined();

    // B) A conexão da sentinela continua perfeitamente operante para consultas subsequentes
    const postSentinelQuery = await sentinelClient<{ test_val: number }[]>`SELECT 9999 as test_val`;
    expect(postSentinelQuery[0].test_val).toBe(9999);

    // C) O backend do cenário foi de fato encerrado pelo fallback controlado
    const scenarioSettled = await scenarioPromise.catch((err) => err);
    expect(scenarioSettled).toBeDefined();

    const [scenarioStillActive] = await db<{ count: number }[]>`
      SELECT count(*)::int as count FROM pg_stat_activity
      WHERE datname = current_database()
        AND pid = ${scenarioIdentity!.pid}
        AND backend_start::text = ${scenarioIdentity!.backendStart}
        AND state = 'active'
    `;
    expect(scenarioStillActive.count).toBe(0);

    // 7. COMPROVAÇÃO DE CASO DE BORDA 1: Ausência de identidade registrada
    // Se ocorrer timeout mas a lista de alvos for vazia, nenhum backend alheio é terminado
    let dummyDone = false;
    const unmonitoredPromise = new Promise((resolve) => setTimeout(() => {
      dummyDone = true;
      resolve("done");
    }, 250));

    await cleanupTestGates({
      gateClient: null,
      db,
      promises: [unmonitoredPromise],
      targetBackends: [], // Lista vazia: ausência de identidade registrada
      timeoutMs: 50,
    });

    // A sentinela permanece intocada e funcional
    const sentinelCheckUnmonitored = await sentinelClient<{ val: number }[]>`SELECT 1111 as val`;
    expect(sentinelCheckUnmonitored[0].val).toBe(1111);
    await unmonitoredPromise;
    expect(dummyDone).toBe(true);

    // 8. COMPROVAÇÃO DE CASO DE BORDA 2: Backend já encerrado antes do cleanup
    const deadClient = postgres(testDatabaseUrl, { max: 1 });
    const deadIdentity = await getClientBackendIdentity(deadClient, "already-dead-client");
    expect(deadIdentity).not.toBeNull();
    await deadClient.end(); // Encerra antes de chamar cleanup

    // Cleanup executado com backend já fechado não lança erro nem afeta outras sessões
    await cleanupTestGates({
      gateClient: null,
      db,
      promises: [],
      targetBackends: [deadIdentity!],
      timeoutMs: 100,
    });

    // A sentinela permanece intocada e funcional
    const sentinelCheckDead = await sentinelClient<{ val: number }[]>`SELECT 2222 as val`;
    expect(sentinelCheckDead[0].val).toBe(2222);

    // 9. Encerramento limpo e verificação de ausência de resíduos
    await sentinelClient.end({ timeout: 5 }).catch(() => {});
    await scenarioWorker.end({ timeout: 5 }).catch(() => {});

    const [finalLocks] = await db<{ count: number }[]>`
      SELECT count(*)::int as count FROM pg_locks l
      JOIN pg_database d ON d.oid = l.database
      WHERE d.datname = current_database()
        AND l.locktype = 'advisory'
        AND l.classid IN (888888, ${BUYER_CYCLE_ADVISORY_LOCK_NAMESPACE})
    `;
    expect(finalLocks.count).toBe(0);
  });

  it("Regra de 04/11/2026: comprado sem destino trava; comprado só para outra loja exige confirmação", async () => {
    const cycleDate = "2026-12-04";
    const stores = await db<{ id: string; slug: string }[]>`SELECT id, slug FROM stores`;
    const storePonta = stores.find((s) => s.slug === "ponta-da-fruta")!;
    const storeBalneario = stores.find((s) => s.slug === "balneario")!;

    const [aipim] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9714, 'AIPIM REGRA', 'CX', 'KG', 30.00, true) RETURNING id
    `;
    const [maca] = await db<{ id: string }[]>`
      INSERT INTO products (erp_code, name, purchase_format, unit, markup, active)
      VALUES (9715, 'MACA FUJI REGRA', 'CX', 'KG', 30.00, true) RETURNING id
    `;
    const [supplier] = await db<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES ('Fornecedor Regra 0411', '33333333000199', 'CNPJ', 'STANDARD', true) RETURNING id
    `;

    for (const store of [storePonta, storeBalneario]) {
      const [order] = await db<{ id: string }[]>`
        INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
        VALUES (${cycleDate}::date, ${cycleDate}::date, now(), ${store.id}::uuid, 1, now(), ${buyerPrincipal.userId}::uuid)
        RETURNING id
      `;
      await db`
        INSERT INTO order_items (order_id, product_id, stock, quantity, snapshot_erp_code, snapshot_name, snapshot_unit)
        VALUES (${order.id}::uuid, ${aipim.id}::uuid, 0, 2, 9714, 'AIPIM REGRA', 'CX'),
               (${order.id}::uuid, ${maca.id}::uuid, 0, 3, 9715, 'MACA FUJI REGRA', 'CX')
      `;
    }
    await db`
      INSERT INTO purchase_cycle_product_costs (purchase_cycle_date, product_id, cost, purchased, purchased_at, updated_by)
      VALUES (${cycleDate}::date, ${aipim.id}::uuid, 40.00, true, now(), ${buyerPrincipal.userId}::uuid),
             (${cycleDate}::date, ${maca.id}::uuid, 90.00, true, now(), ${buyerPrincipal.userId}::uuid)
    `;
    // Maçã comprada só para a Ponta da Fruta; Aipim marcado como comprado sem destino.
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supplier.id,
      allocations: [{ productId: maca.id, stores: [{ storeId: storePonta.id, destinedQuantity: "3.00" }] }],
    });

    // A tela mostra o Aipim como pendente e a Maçã para confirmar no Balneário.
    const ws = await readBuyerAllocationWorkspace(buyerPrincipal, cycleDate, null, storeBalneario.id);
    expect(ws.unassignedPurchasedProducts.map((p) => p.id)).toEqual([aipim.id]);
    expect(ws.storeClosures[storeBalneario.id]?.purchasedWithoutDestination?.map((g) => g.productId)).toEqual([aipim.id]);
    expect(ws.storeClosures[storeBalneario.id]?.purchasedZeroForStore?.map((g) => g.productId)).toEqual([maca.id]);

    // Trava: Aipim comprado sem destino, mesmo confirmando os cortes.
    await expect(closeStoreWithPreview(buyerPrincipal, cycleDate, storeBalneario.id)).rejects.toThrow(
      /sem destinação em nenhum fornecedor/,
    );

    // Comprador informa o Aipim (comprado só para a Ponta da Fruta).
    await saveSupplierAllocations(buyerPrincipal, {
      cycleDate,
      supplierId: supplier.id,
      allocations: [{ productId: aipim.id, stores: [{ storeId: storePonta.id, destinedQuantity: "2.00" }] }],
    });

    // Sem confirmação explícita, o Balneário não finaliza.
    await expect(
      closeStoreWithPreview(buyerPrincipal, cycleDate, storeBalneario.id, { confirmPurchasedZeroCuts: false }),
    ).rejects.toThrow(/Confirme o corte/);

    // Com confirmação, finaliza com os dois cortes totais.
    const closed = await closeStoreWithPreview(buyerPrincipal, cycleDate, storeBalneario.id, { confirmPurchasedZeroCuts: true });
    expect(closed.success).toBe(true);
    expect(closed.cuts.filter((c) => c.status === "TOTAL_CUT")).toHaveLength(2);
  });
});
