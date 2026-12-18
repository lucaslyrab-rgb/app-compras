import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { database } from "../../src/db/client";
import { hashPassword, hashToken, sessionExpiries, UserValidationError } from "../../src/modules/identity/domain";
import {
  authenticate,
  createUser,
  findPrincipal,
  listStoresForFilters,
  toggleUserActive,
} from "../../src/modules/identity/repository";
import { listCyclesPendingClosure } from "../../src/modules/purchasing/cycle-archive/repository";
import { loadSupplierBillingReport } from "../../src/modules/purchasing/reports/supplier-billing/repository";

const integration = process.env.DATABASE_URL ? describe : describe.skip;

// Loja que fechou (ex.: Balneário, migração 0029): sai da operação, mas o histórico continua.
integration("Loja inativa", () => {
  const stamp = Date.now();
  const password = "LojaFechada2026";
  // Ciclo antigo e exclusivo deste teste, com pedido da loja inativa e sem conferência.
  const pastCycle = "2003-03-03";
  let inactiveStoreId: string;
  let storeUserId: string;
  let storeUserEmail: string;
  let actorId: string;
  let supplierId: string;

  beforeAll(async () => {
    const { sql } = database();
    [{ id: inactiveStoreId }] = await sql<{ id: string }[]>`
      INSERT INTO stores (slug, name, active) VALUES (${`fechada-${stamp}`}, 'Loja Fechada', false) RETURNING id
    `;
    [{ id: actorId }] = await sql<{ id: string }[]>`
      INSERT INTO users (email, name, password_hash, role, active, permissions)
      VALUES (${`gestor-${stamp}@example.com`}, 'Gestor', 'dummy', 'GESTOR', true, ARRAY['gestor:usuarios']::text[])
      RETURNING id
    `;
    storeUserEmail = `fechada-${stamp}@example.com`;
    // Login ainda ativo de propósito: a loja inativa sozinha já deve bloquear o acesso.
    [{ id: storeUserId }] = await sql<{ id: string }[]>`
      INSERT INTO users (email, name, password_hash, role, store_id, active, permissions)
      VALUES (${storeUserEmail}, 'Operador Fechada', ${await hashPassword(password)}, 'LOJA', ${inactiveStoreId}::uuid, true,
              ARRAY['pedidos:criar', 'pedidos:historico']::text[])
      RETURNING id
    `;
    const [order] = await sql<{ id: string }[]>`
      INSERT INTO orders (order_date, purchase_cycle_date, cutoff_at, store_id, revision, submitted_at, submitted_by)
      VALUES (${pastCycle}::date, ${pastCycle}::date, now(), ${inactiveStoreId}::uuid, 1, now(), ${storeUserId}::uuid)
      RETURNING id
    `;
    expect(order.id).toBeTruthy();
    [{ id: supplierId }] = await sql<{ id: string }[]>`
      INSERT INTO suppliers (corporate_name, tax_id, tax_id_type, tax_invoice_rule, active)
      VALUES (${`Fornecedor Loja Fechada ${stamp}`}, ${String(stamp).slice(-11).padStart(11, "0")}, 'CPF', 'STANDARD', true)
      RETURNING id
    `;
  });

  afterAll(async () => {
    // Pedido enviado é imutável, então a loja, o pedido e quem enviou ficam no banco de teste;
    // as sessões são encerradas para não sobrar acesso.
    await database().sql`UPDATE sessions SET revoked_at = now() WHERE user_id = ${storeUserId}::uuid AND revoked_at IS NULL`;
  });

  it("a migração 0029 deixa Balneário e os logins dela inativos", async () => {
    const { sql } = database();
    const [store] = await sql<{ active: boolean }[]>`SELECT active FROM stores WHERE slug = 'balneario'`;
    expect(store.active).toBe(false);
    const [{ count }] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM users u JOIN stores s ON s.id = u.store_id
      WHERE s.slug = 'balneario' AND u.active
    `;
    expect(count).toBe(0);
  });

  it("usuário de loja inativa não entra e a sessão aberta deixa de valer", async () => {
    expect(await authenticate(storeUserEmail, password)).toBeNull();

    const token = `token-loja-fechada-${stamp}`;
    await database().sql`
      INSERT INTO sessions (user_id, token_hash, idle_expires_at, absolute_expires_at)
      VALUES (${storeUserId}::uuid, ${hashToken(token)}, ${sessionExpiries().idleExpiresAt.toISOString()}::timestamptz,
              ${sessionExpiries().absoluteExpiresAt.toISOString()}::timestamptz)
    `;
    expect(await findPrincipal(token)).toBeNull();
  });

  it("não cria nem reativa usuário em loja inativa", async () => {
    await expect(
      createUser({
        name: "Novo Operador",
        email: `novo-${stamp}@example.com`,
        role: "LOJA",
        storeId: inactiveStoreId,
        permissions: ["pedidos:criar", "pedidos:historico"],
        password,
        passwordConfirmation: password,
        actorId,
      }),
    ).rejects.toThrow(UserValidationError);

    const [user] = await database().sql<{ updated_at: Date }[]>`
      UPDATE users SET active = false WHERE id = ${storeUserId}::uuid RETURNING updated_at
    `;
    await expect(
      toggleUserActive({ id: storeUserId, active: true, expectedUpdatedAt: user.updated_at, actorId }),
    ).rejects.toThrow("A loja Loja Fechada está inativa");
  });

  it("filtros de histórico listam a loja inativa depois das ativas", async () => {
    const options = await listStoresForFilters();
    expect(options.find((s) => s.id === inactiveStoreId)).toMatchObject({ name: "Loja Fechada (inativa)", active: false });
    const firstInactive = options.findIndex((s) => !s.active);
    expect(options.slice(firstInactive).every((s) => !s.active)).toBe(true);
  });

  it("pedido sem conferência da loja inativa mantém o ciclo antigo pendente de encerramento", async () => {
    const { cycles } = await listCyclesPendingClosure();
    const cycle = cycles.find((c) => c.cycleDate === pastCycle);
    expect(cycle?.stores.find((s) => s.storeId === inactiveStoreId)).toMatchObject({ hasOrder: true, conference: "NOT_STARTED" });
    // Balneário, inativa e sem pedido neste ciclo, não aparece.
    expect(cycle?.stores.some((s) => s.storeName === "MultiShow Balneário")).toBe(false);
  });

  it("faturamento do fornecedor mostra a loja inativa só nos ciclos em que ela teve pedido", async () => {
    const withOrder = await loadSupplierBillingReport(supplierId, pastCycle);
    expect(withOrder.stores.some((s) => s.storeId === inactiveStoreId)).toBe(true);

    const otherCycle = await loadSupplierBillingReport(supplierId, "2003-03-10");
    expect(otherCycle.stores.some((s) => s.storeId === inactiveStoreId)).toBe(false);
  });
});
