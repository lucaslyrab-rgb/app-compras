import type postgres from "postgres";
import { database } from "@/db/client";
import {
  ConferenceValidationError,
  calculateConferenceProgress,
  assertCanFinalizeConference,
  validateReceivedWeight,
  type ConferenceCycleOption,
  type ConferenceHeader,
  type ConferenceItem,
} from "./domain";

const CONFERENCE_UNIQUE_VIOLATION = "23505";

export type ConferenceInputDraft = {
  productId: string;
  rawWeight: string;
  isUnreceived: boolean;
  savedAt: string;
};

/** Registra a edição sem alterar a conferência oficial ou sua versão. */
export async function recordConferenceInputDraft(params: {
  conferenceId: string;
  storeId: string;
  userId: string;
  productId: string;
  expectedVersion: number;
  rawWeight: string;
  isUnreceived: boolean;
}): Promise<string> {
  const { sql } = database();
  return sql.begin(async (tx) => {
    // O lock serializa este registro com Salvar Parcial/Finalizar; um envio atrasado
    // nunca ressuscita uma edição anterior depois que a versão oficial avançou.
    const [conf] = await tx`
      SELECT c.purchase_cycle_date::text AS cycle_date
      FROM store_delivery_conferences c
      JOIN store_delivery_conference_items i ON i.conference_id = c.id
        AND i.product_id = ${params.productId}::uuid AND i.removed_from_order = false
      WHERE c.id = ${params.conferenceId}::uuid
        AND c.store_id = ${params.storeId}::uuid
        AND c.status = 'IN_PROGRESS'
        AND c.version = ${params.expectedVersion}
      FOR SHARE OF c
    `;
    if (!conf) throw new ConferenceValidationError("A conferência mudou. Atualize a página antes de continuar.");
    const [row] = await tx`
      INSERT INTO audit_events (id, actor_id, action, entity_type, entity_id, metadata, created_at)
      VALUES (gen_random_uuid(), ${params.userId}::uuid,
        'store_delivery_conference.input_draft', 'store_delivery_conferences', ${params.conferenceId},
        ${JSON.stringify({
          storeId: params.storeId,
          cycleDate: conf.cycle_date,
          productId: params.productId,
          rawWeight: params.rawWeight,
          isUnreceived: params.isUnreceived,
          conferenceVersion: params.expectedVersion,
        })}::jsonb,
        now())
      RETURNING created_at::text AS saved_at
    `;
    return row.saved_at;
  });
}

export async function getConferenceInputDrafts(conferenceId: string, userId: string, storeId?: string): Promise<ConferenceInputDraft[]> {
  const { sql } = database();
  const rows = await sql`
    SELECT DISTINCT ON (a.metadata->>'productId')
      a.metadata->>'productId' AS product_id,
      a.metadata->>'rawWeight' AS raw_weight,
      (a.metadata->>'isUnreceived')::boolean AS is_unreceived,
      a.created_at::text AS saved_at
    FROM audit_events a
    JOIN store_delivery_conference_items i ON i.conference_id::text = a.entity_id
      AND i.product_id::text = a.metadata->>'productId' AND i.removed_from_order = false
    JOIN store_delivery_conferences c ON c.id = i.conference_id
    WHERE a.entity_type = 'store_delivery_conferences'
      AND a.entity_id = ${conferenceId}
      AND c.status = 'IN_PROGRESS'
      AND (
        (a.actor_id = ${userId}::uuid AND (${storeId ?? null}::uuid IS NULL OR c.store_id = ${storeId ?? null}::uuid))
        OR (
          c.store_id = ${storeId ?? null}::uuid
          AND i.checked_at IS NULL AND i.received_weight_kg IS NULL AND NOT i.is_unreceived
        )
      )
      AND a.metadata->>'storeId' = c.store_id::text
      AND a.metadata->>'cycleDate' = c.purchase_cycle_date::text
      AND a.action = 'store_delivery_conference.input_draft'
      AND a.created_at > i.updated_at
    ORDER BY a.metadata->>'productId', a.created_at DESC, a.id DESC
  `;
  return rows.map((row) => ({
    productId: row.product_id,
    rawWeight: row.raw_weight ?? "",
    isUnreceived: Boolean(row.is_unreceived),
    savedAt: row.saved_at,
  }));
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { code?: string }).code === CONFERENCE_UNIQUE_VIOLATION;
}

export async function getStoreConference(
  storeId: string,
  cycleDate: string
): Promise<{ header: ConferenceHeader; items: ConferenceItem[] } | null> {
  const { sql } = database();

  // 1. Busca conferência existente no ciclo
  const [existing] = await sql`
    SELECT
      c.id,
      c.purchase_cycle_date::text AS purchase_cycle_date,
      c.store_id,
      s.name AS store_name,
      c.order_id,
      c.order_revision,
      c.status,
      c.total_items,
      c.verified_items,
      c.finalized_at::text AS finalized_at,
      c.finalized_by,
      u.name AS finalizer_name,
      c.cancelled_at::text AS cancelled_at,
      c.cancelled_by,
      c.cancellation_reason,
      c.version,
      c.created_at::text AS created_at,
      c.updated_at::text AS updated_at
    FROM store_delivery_conferences c
    INNER JOIN stores s ON s.id = c.store_id
    LEFT JOIN users u ON u.id = c.finalized_by
    WHERE c.store_id = ${storeId}::uuid
      AND c.purchase_cycle_date = ${cycleDate}::date
    LIMIT 1
  `;

  if (existing) {
    // Conferências finalizadas/canceladas são histórico encerrado: não revalidar
    // contra o pedido atual. Conferências em andamento precisam refletir se a
    // loja revisou ou cancelou o pedido depois que esta conferência foi criada.
    let orderSyncStatus: ConferenceHeader["orderSyncStatus"] = "SYNCED";
    if (existing.status === "IN_PROGRESS") {
      const [currentOrder] = await sql`
        SELECT id, revision
        FROM orders
        WHERE store_id = ${storeId}::uuid
          AND purchase_cycle_date = ${cycleDate}::date
          AND cancelled_at IS NULL
        ORDER BY revision DESC
        LIMIT 1
      `;
      if (!currentOrder) {
        orderSyncStatus = "CANCELLED_WITHOUT_REPLACEMENT";
      } else if (currentOrder.id !== existing.order_id) {
        orderSyncStatus = "REVISED";
      }
    }

    const items = await sql`
      SELECT 
        ci.id,
        ci.conference_id,
        ci.product_id,
        p.erp_code,
        p.name AS product_name,
        p.photo_key,
        p.photo_updated_at::text AS photo_updated_at,
        p.is_packaged,
        ci.ordered_quantity::float AS ordered_quantity,
        ci.ordered_unit,
        ci.received_weight_kg::float AS received_weight_kg,
        ci.is_unreceived,
        ci.checked_at::text AS checked_at,
        ci.checked_by,
        u.name AS checker_name,
        ci.added_outside_order,
        ci.added_at::text AS added_at,
        ua.name AS added_by_name
      FROM store_delivery_conference_items ci
      INNER JOIN products p ON p.id = ci.product_id
      LEFT JOIN users u ON u.id = ci.checked_by
      LEFT JOIN users ua ON ua.id = ci.added_by
      WHERE ci.conference_id = ${existing.id}::uuid
        AND ci.removed_from_order = false
      ORDER BY p.is_packaged ASC, p.name ASC
    `;

    return {
      header: {
        id: existing.id,
        purchaseCycleDate: existing.purchase_cycle_date,
        storeId: existing.store_id,
        storeName: existing.store_name,
        orderId: existing.order_id,
        orderRevision: existing.order_revision,
        status: existing.status,
        totalItems: existing.total_items,
        verifiedItems: existing.verified_items,
        finalizedAt: existing.finalized_at,
        finalizedBy: existing.finalized_by,
        finalizerName: existing.finalizer_name,
        cancelledAt: existing.cancelled_at,
        cancelledBy: existing.cancelled_by,
        cancellationReason: existing.cancellation_reason,
        version: existing.version,
        createdAt: existing.created_at,
        updatedAt: existing.updated_at,
        orderSyncStatus,
      },
      items: items.map((it) => ({
        id: it.id,
        conferenceId: it.conference_id,
        productId: it.product_id,
        erpCode: it.erp_code,
        productName: it.product_name,
        photoKey: it.photo_key,
        photoUpdatedAt: it.photo_updated_at,
        isPackaged: Boolean(it.is_packaged),
        orderedQuantity: it.ordered_quantity,
        orderedUnit: it.ordered_unit,
        receivedWeightKg: it.received_weight_kg,
        isUnreceived: it.is_unreceived,
        checkedAt: it.checked_at,
        checkedBy: it.checked_by,
        checkerName: it.checker_name,
        addedOutsideOrder: Boolean(it.added_outside_order),
        addedAt: it.added_at ?? null,
        addedByName: it.added_by_name ?? null,
      })),
    };
  }

  // 2. Se não existe conferência, procura o pedido enviado da loja para o ciclo
  const [order] = await sql`
    SELECT 
      o.id,
      o.revision,
      o.store_id,
      s.name AS store_name
    FROM orders o
    INNER JOIN stores s ON s.id = o.store_id
    WHERE o.store_id = ${storeId}::uuid
      AND o.purchase_cycle_date = ${cycleDate}::date
      AND o.cancelled_at IS NULL
    ORDER BY o.revision DESC
    LIMIT 1
  `;

  if (!order) {
    return null;
  }

  // Busca itens com quantidade > 0 do pedido
  const orderItems = await sql`
    SELECT 
      oi.product_id,
      oi.quantity::float AS quantity,
      oi.snapshot_unit,
      p.erp_code,
      p.name AS product_name,
      p.purchase_format,
      p.photo_key,
      p.photo_updated_at::text AS photo_updated_at,
      p.is_packaged
    FROM order_items oi
    INNER JOIN products p ON p.id = oi.product_id
    WHERE oi.order_id = ${order.id}::uuid
      AND oi.quantity > 0
    ORDER BY p.is_packaged ASC, p.name ASC
  `;

  if (orderItems.length === 0) {
    return null;
  }

  // Inicializa o cabeçalho e itens de conferência atomicamente
  try {
    return await sql.begin(async (tx) => {
    const [createdConf] = await tx`
      INSERT INTO store_delivery_conferences (
        purchase_cycle_date,
        store_id,
        order_id,
        order_revision,
        status,
        total_items,
        verified_items
      ) VALUES (
        ${cycleDate}::date,
        ${storeId}::uuid,
        ${order.id}::uuid,
        ${order.revision},
        'IN_PROGRESS',
        ${orderItems.length},
        0
      )
      RETURNING 
        id,
        purchase_cycle_date::text AS purchase_cycle_date,
        store_id,
        order_id,
        order_revision,
        status,
        total_items,
        verified_items,
        finalized_at::text AS finalized_at,
        finalized_by,
        version,
        created_at::text AS created_at,
        updated_at::text AS updated_at
    `;

    const insertedItems: ConferenceItem[] = [];

    for (const item of orderItems) {
      const unit = item.purchase_format || item.snapshot_unit || "CX";
      const [ci] = await tx`
        INSERT INTO store_delivery_conference_items (
          conference_id,
          product_id,
          ordered_quantity,
          ordered_unit,
          received_weight_kg,
          is_unreceived
        ) VALUES (
          ${createdConf.id}::uuid,
          ${item.product_id}::uuid,
          ${item.quantity},
          ${unit},
          NULL,
          false
        )
        RETURNING 
          id,
          conference_id,
          product_id,
          ordered_quantity::float AS ordered_quantity,
          ordered_unit,
          received_weight_kg::float AS received_weight_kg,
          is_unreceived,
          checked_at::text AS checked_at,
          checked_by
      `;

      insertedItems.push({
        id: ci.id,
        conferenceId: ci.conference_id,
        productId: ci.product_id,
        erpCode: item.erp_code,
        productName: item.product_name,
        photoKey: item.photo_key,
        photoUpdatedAt: item.photo_updated_at,
        isPackaged: Boolean(item.is_packaged),
        orderedQuantity: ci.ordered_quantity,
        orderedUnit: ci.ordered_unit,
        receivedWeightKg: ci.received_weight_kg,
        isUnreceived: ci.is_unreceived,
        checkedAt: ci.checked_at,
        checkedBy: ci.checked_by,
        checkerName: null,
        addedOutsideOrder: false,
        addedAt: null,
        addedByName: null,
      });
    }

    return {
      header: {
        id: createdConf.id,
        purchaseCycleDate: createdConf.purchase_cycle_date,
        storeId: createdConf.store_id,
        storeName: order.store_name,
        orderId: createdConf.order_id,
        orderRevision: createdConf.order_revision,
        status: createdConf.status,
        totalItems: createdConf.total_items,
        verifiedItems: createdConf.verified_items,
        finalizedAt: createdConf.finalized_at,
        finalizedBy: createdConf.finalized_by,
        finalizerName: null,
        cancelledAt: null,
        cancelledBy: null,
        cancellationReason: null,
        version: createdConf.version,
        createdAt: createdConf.created_at,
        updatedAt: createdConf.updated_at,
        orderSyncStatus: "SYNCED",
      },
      items: insertedItems,
    };
    });
  } catch (error) {
    // Duas requisições concorrentes podem checar "não existe conferência" e tentar
    // criar ao mesmo tempo; a constraint única (purchase_cycle_date, store_id) rejeita
    // a segunda. Em vez de propagar erro, recarrega a conferência que a outra já criou.
    if (isUniqueViolation(error)) {
      return getStoreConference(storeId, cycleDate);
    }
    throw error;
  }
}

/**
 * Lista os ciclos que o seletor de /conferencia pode oferecer. TODA pendência
 * (NOT_STARTED ou IN_PROGRESS) é sempre incluída, não importa a idade - uma
 * conferência pendente antiga nunca deve desaparecer só porque ciclos novos já
 * encerrados (FINALIZED ou CANCELLED) se acumularam. Só o histórico encerrado
 * é limitado/recente, como contexto; ele não representa trabalho pendente.
 */
export async function listStoreConferenceCycles(
  storeId: string,
  finalizedHistoryLimit = 14
): Promise<ConferenceCycleOption[]> {
  const { sql } = database();

  const rows = await sql`
    WITH cycle_dates AS (
      SELECT purchase_cycle_date FROM (
        SELECT DISTINCT purchase_cycle_date FROM orders
        WHERE store_id = ${storeId}::uuid AND cancelled_at IS NULL
        UNION
        SELECT DISTINCT purchase_cycle_date FROM store_delivery_conferences
        WHERE store_id = ${storeId}::uuid
      ) all_cycles
      -- Ciclos encerrados pelo Gestor ("Encerrar ciclo") não aparecem mais para a loja.
      WHERE purchase_cycle_date NOT IN (SELECT purchase_cycle_date FROM purchase_cycle_archives)
    ),
    joined AS (
      SELECT
        cd.purchase_cycle_date,
        COALESCE(c.status, 'NOT_STARTED') AS status,
        COALESCE(c.total_items, 0) AS total_items,
        COALESCE(c.verified_items, 0) AS verified_items
      FROM cycle_dates cd
      LEFT JOIN store_delivery_conferences c
        ON c.store_id = ${storeId}::uuid AND c.purchase_cycle_date = cd.purchase_cycle_date
    ),
    pending AS (
      SELECT * FROM joined WHERE status NOT IN ('FINALIZED', 'CANCELLED')
    ),
    recent_finalized AS (
      SELECT * FROM joined WHERE status IN ('FINALIZED', 'CANCELLED')
      ORDER BY purchase_cycle_date DESC
      LIMIT ${finalizedHistoryLimit}
    )
    SELECT purchase_cycle_date::text AS cycle_date, status, total_items, verified_items FROM pending
    UNION
    SELECT purchase_cycle_date::text AS cycle_date, status, total_items, verified_items FROM recent_finalized
    ORDER BY cycle_date ASC
  `;

  return rows.map((r) => ({
    cycleDate: r.cycle_date as string,
    status: r.status as ConferenceCycleOption["status"],
    totalItems: r.total_items as number,
    verifiedItems: r.verified_items as number,
  }));
}

export async function listRecentConferences(
  storeId: string,
  limit = 5
): Promise<Array<{ cycleDate: string; status: string; totalItems: number; verifiedItems: number }>> {
  const { sql } = database();

  const rows = await sql`
    SELECT
      c.purchase_cycle_date::text AS cycle_date,
      c.status,
      c.total_items,
      c.verified_items
    FROM store_delivery_conferences c
    WHERE c.store_id = ${storeId}::uuid
    ORDER BY c.purchase_cycle_date DESC
    LIMIT ${limit}
  `;

  return rows.map((r) => ({
    cycleDate: r.cycle_date,
    status: r.status,
    totalItems: r.total_items,
    verifiedItems: r.verified_items,
  }));
}

export async function saveConferenceDraft(params: {
  conferenceId: string;
  storeId: string;
  userId: string;
  expectedVersion: number;
  items: Array<{
    productId: string;
    receivedWeightKg: number | null;
    isUnreceived: boolean;
  }>;
}): Promise<{ total: number; verified: number; pending: number; percent: number; version: number }> {
  const { sql } = database();

  return await sql.begin(async (tx) => {
    // 1. Bloqueia a conferência para evitar escrita concorrente
    const [conf] = await tx`
      SELECT id, status, total_items, version
      FROM store_delivery_conferences
      WHERE id = ${params.conferenceId}::uuid
        AND store_id = ${params.storeId}::uuid
      FOR UPDATE
    `;

    if (!conf) {
      throw new ConferenceValidationError("Conferência não encontrada para esta loja.");
    }

    if (conf.status !== "IN_PROGRESS") {
      throw new ConferenceValidationError(
        conf.status === "CANCELLED"
          ? "Esta conferência foi cancelada e não permite alterações."
          : "Esta conferência já está finalizada e não permite alterações."
      );
    }

    // 1b. O bloqueio FOR UPDATE serializa escritas concorrentes, mas sem checar a versão
    // esperada a última gravação sempre venceria mesmo enviando dados antigos (ex.: um
    // operador reabre a tela antes da pesagem de outro e devolve um item já conferido
    // para pendente). Rejeita a gravação se a conferência avançou desde que foi lida.
    if (conf.version !== params.expectedVersion) {
      throw new ConferenceValidationError(
        "Esta conferência foi atualizada por outra sessão desde o seu último carregamento. Atualize a página para ver os dados mais recentes antes de salvar."
      );
    }

    // 2. Atualiza cada item enviado
    for (const item of params.items) {
      validateReceivedWeight(item.receivedWeightKg);

      if (item.isUnreceived) {
        await tx`
          UPDATE store_delivery_conference_items
          SET 
            received_weight_kg = 0.00,
            is_unreceived = true,
            checked_at = now(),
            checked_by = ${params.userId}::uuid,
            updated_at = now()
          WHERE conference_id = ${params.conferenceId}::uuid
            AND product_id = ${item.productId}::uuid
        `;
      } else if (item.receivedWeightKg !== null && item.receivedWeightKg > 0) {
        await tx`
          UPDATE store_delivery_conference_items
          SET 
            received_weight_kg = ${item.receivedWeightKg},
            is_unreceived = false,
            checked_at = now(),
            checked_by = ${params.userId}::uuid,
            updated_at = now()
          WHERE conference_id = ${params.conferenceId}::uuid
            AND product_id = ${item.productId}::uuid
        `;
      } else {
        // Volta para pendente
        await tx`
          UPDATE store_delivery_conference_items
          SET 
            received_weight_kg = NULL,
            is_unreceived = false,
            checked_at = NULL,
            checked_by = NULL,
            updated_at = now()
          WHERE conference_id = ${params.conferenceId}::uuid
            AND product_id = ${item.productId}::uuid
        `;
      }
    }

    // 3. Recalcula verified_items
    const [{ verifiedCount }] = await tx<{ verifiedCount: number }[]>`
      SELECT count(*)::int AS "verifiedCount"
      FROM store_delivery_conference_items
      WHERE conference_id = ${params.conferenceId}::uuid
        AND removed_from_order = false
        AND (is_unreceived = true OR (received_weight_kg IS NOT NULL AND received_weight_kg > 0))
    `;

    const [{ version: newVersion }] = await tx`
      UPDATE store_delivery_conferences
      SET
        verified_items = ${verifiedCount},
        version = version + 1,
        updated_at = now()
      WHERE id = ${params.conferenceId}::uuid
      RETURNING version
    `;

    // 4. Trilha de auditoria
    await tx`
      INSERT INTO audit_events (
        id, actor_id, action, entity_type, entity_id, metadata, created_at
      ) VALUES (
        gen_random_uuid(),
        ${params.userId}::uuid,
        'store_delivery_conference.save_draft',
        'store_delivery_conferences',
        ${params.conferenceId},
        ${JSON.stringify({
          storeId: params.storeId,
          verifiedItems: verifiedCount,
          totalItems: conf.total_items,
        })}::jsonb,
        now()
      )
    `;

    const progress = calculateConferenceProgress(params.items);
    return { ...progress, version: newVersion as number };
  });
}

export async function finalizeConference(params: {
  conferenceId: string;
  storeId: string;
  userId: string;
  expectedVersion: number;
  items: Array<{
    productId: string;
    productName?: string;
    receivedWeightKg: number | null;
    isUnreceived: boolean;
  }>;
}): Promise<void> {
  const { sql } = database();

  await sql.begin(async (tx) => {
    // 1. Bloqueia a conferência
    const [conf] = await tx`
      SELECT id, status, total_items, version, order_id, purchase_cycle_date::text AS purchase_cycle_date
      FROM store_delivery_conferences
      WHERE id = ${params.conferenceId}::uuid
        AND store_id = ${params.storeId}::uuid
      FOR UPDATE
    `;

    if (!conf) {
      throw new ConferenceValidationError("Conferência não encontrada para esta loja.");
    }

    if (conf.status !== "IN_PROGRESS") {
      throw new ConferenceValidationError(
        conf.status === "CANCELLED"
          ? "Esta conferência foi cancelada e não pode ser finalizada."
          : "Esta conferência já se encontra finalizada."
      );
    }

    if (conf.version !== params.expectedVersion) {
      throw new ConferenceValidationError(
        "Esta conferência foi atualizada por outra sessão desde o seu último carregamento. Atualize a página para ver os dados mais recentes antes de finalizar."
      );
    }

    // 1b. Reconfirma que o pedido que originou esta conferência continua sendo a
    // revisão vigente da loja para o ciclo. Revisão nova ou cancelamento depois da
    // criação da conferência não pode ser finalizado como se nada tivesse mudado.
    const [currentOrder] = await tx`
      SELECT id
      FROM orders
      WHERE store_id = ${params.storeId}::uuid
        AND purchase_cycle_date = ${conf.purchase_cycle_date}::date
        AND cancelled_at IS NULL
      ORDER BY revision DESC
      LIMIT 1
    `;

    if (!currentOrder) {
      throw new ConferenceValidationError(
        "O pedido desta loja foi cancelado sem revisão substituta para este ciclo; não há o que finalizar. Cancele esta conferência em vez de finalizá-la."
      );
    }
    if (currentOrder.id !== conf.order_id) {
      throw new ConferenceValidationError(
        "O pedido desta loja foi revisado depois que esta conferência foi iniciada. Sincronize com o pedido vigente antes de finalizar."
      );
    }

    // 2. Salva todos os itens recebidos
    for (const item of params.items) {
      validateReceivedWeight(item.receivedWeightKg);

      if (item.isUnreceived) {
        await tx`
          UPDATE store_delivery_conference_items
          SET 
            received_weight_kg = 0.00,
            is_unreceived = true,
            checked_at = now(),
            checked_by = ${params.userId}::uuid,
            updated_at = now()
          WHERE conference_id = ${params.conferenceId}::uuid
            AND product_id = ${item.productId}::uuid
        `;
      } else if (item.receivedWeightKg !== null && item.receivedWeightKg > 0) {
        await tx`
          UPDATE store_delivery_conference_items
          SET 
            received_weight_kg = ${item.receivedWeightKg},
            is_unreceived = false,
            checked_at = now(),
            checked_by = ${params.userId}::uuid,
            updated_at = now()
          WHERE conference_id = ${params.conferenceId}::uuid
            AND product_id = ${item.productId}::uuid
        `;
      } else {
        await tx`
          UPDATE store_delivery_conference_items
          SET 
            received_weight_kg = NULL,
            is_unreceived = false,
            checked_at = NULL,
            checked_by = NULL,
            updated_at = now()
          WHERE conference_id = ${params.conferenceId}::uuid
            AND product_id = ${item.productId}::uuid
        `;
      }
    }

    // 3. Validação estrita de finalização: 100% dos itens verificados
    const allDbItems = await tx`
      SELECT 
        ci.product_id,
        p.name AS product_name,
        ci.received_weight_kg::float AS received_weight_kg,
        ci.is_unreceived
      FROM store_delivery_conference_items ci
      INNER JOIN products p ON p.id = ci.product_id
      WHERE ci.conference_id = ${params.conferenceId}::uuid
        AND ci.removed_from_order = false
    `;

    assertCanFinalizeConference(
      allDbItems.map((it) => ({
        productName: it.product_name,
        receivedWeightKg: it.received_weight_kg,
        isUnreceived: it.is_unreceived,
      }))
    );

    // 4. Marca status FINALIZED
    await tx`
      UPDATE store_delivery_conferences
      SET 
        status = 'FINALIZED',
        verified_items = total_items,
        finalized_at = now(),
        finalized_by = ${params.userId}::uuid,
        version = version + 1,
        updated_at = now()
      WHERE id = ${params.conferenceId}::uuid
    `;

    // 5. Trilha de auditoria
    await tx`
      INSERT INTO audit_events (
        id, actor_id, action, entity_type, entity_id, metadata, created_at
      ) VALUES (
        gen_random_uuid(),
        ${params.userId}::uuid,
        'store_delivery_conference.finalize',
        'store_delivery_conferences',
        ${params.conferenceId},
        ${JSON.stringify({
          storeId: params.storeId,
          totalItems: conf.total_items,
          verifiedItems: conf.total_items,
        })}::jsonb,
        now()
      )
    `;
  });
}

/**
 * Reconcilia uma conferência em andamento com a revisão de pedido vigente da loja,
 * quando a revisão que originou a conferência foi substituída ou cancelada
 * (ConferenceHeader.orderSyncStatus === "REVISED"). Não apaga nada: produtos que saíram da
 * revisão vigente são marcados `removed_from_order`, preservando a pesagem e o
 * histórico para auditoria; produtos novos entram como pendentes; produtos que
 * continuam na revisão têm apenas `ordered_quantity`/`ordered_unit` atualizados,
 * mantendo a pesagem já registrada (pesagem aproveitável).
 */
export async function reconcileConferenceWithCurrentOrder(params: {
  conferenceId: string;
  storeId: string;
  userId: string;
}): Promise<{ header: ConferenceHeader; items: ConferenceItem[] } | null> {
  const { sql } = database();

  const cycleDate = await sql.begin(async (tx) => {
    const [conf] = await tx`
      SELECT id, status, order_id, order_revision, purchase_cycle_date::text AS purchase_cycle_date
      FROM store_delivery_conferences
      WHERE id = ${params.conferenceId}::uuid
        AND store_id = ${params.storeId}::uuid
      FOR UPDATE
    `;

    if (!conf) {
      throw new ConferenceValidationError("Conferência não encontrada para esta loja.");
    }

    if (conf.status !== "IN_PROGRESS") {
      throw new ConferenceValidationError(
        conf.status === "CANCELLED"
          ? "Esta conferência foi cancelada e não pode ser reconciliada."
          : "Esta conferência já está finalizada e não pode ser reconciliada."
      );
    }

    const [currentOrder] = await tx`
      SELECT id, revision
      FROM orders
      WHERE store_id = ${params.storeId}::uuid
        AND purchase_cycle_date = ${conf.purchase_cycle_date}::date
        AND cancelled_at IS NULL
      ORDER BY revision DESC
      LIMIT 1
    `;

    if (!currentOrder) {
      throw new ConferenceValidationError(
        "Não há pedido vigente desta loja para este ciclo (o pedido foi cancelado sem substituição). Use a opção de cancelar a conferência em vez de sincronizar."
      );
    }

    if (currentOrder.id === conf.order_id) {
      // Já está sincronizada com a revisão vigente; nada a reconciliar.
      return conf.purchase_cycle_date as string;
    }

    const newOrderItems = await tx`
      SELECT oi.product_id, oi.quantity::float AS quantity, oi.snapshot_unit, p.purchase_format
      FROM order_items oi
      INNER JOIN products p ON p.id = oi.product_id
      WHERE oi.order_id = ${currentOrder.id}::uuid
        AND oi.quantity > 0
    `;
    const newProductIds = new Set(newOrderItems.map((it) => it.product_id as string));

    const existingItems = await tx`
      SELECT id, product_id, removed_from_order, added_outside_order
      FROM store_delivery_conference_items
      WHERE conference_id = ${params.conferenceId}::uuid
    `;
    const existingByProduct = new Map(existingItems.map((it) => [it.product_id as string, it]));

    let added = 0;
    let removed = 0;
    let updated = 0;

    for (const item of newOrderItems) {
      const unit = item.purchase_format || item.snapshot_unit || "CX";
      const existingItem = existingByProduct.get(item.product_id as string);

      if (!existingItem) {
        await tx`
          INSERT INTO store_delivery_conference_items (
            conference_id, product_id, ordered_quantity, ordered_unit,
            received_weight_kg, is_unreceived, removed_from_order
          ) VALUES (
            ${params.conferenceId}::uuid, ${item.product_id}::uuid, ${item.quantity}, ${unit},
            NULL, false, false
          )
        `;
        added += 1;
      } else {
        await tx`
          UPDATE store_delivery_conference_items
          SET ordered_quantity = ${item.quantity}, ordered_unit = ${unit}, removed_from_order = false,
              -- Item lançado fora do pedido que passou a constar na revisão vigente
              -- vira item do pedido (added_by é mantido como histórico).
              added_outside_order = false, added_at = NULL,
              updated_at = now()
          WHERE id = ${existingItem.id}::uuid
        `;
        if (existingItem.removed_from_order) updated += 1;
      }
    }

    for (const existingItem of existingItems) {
      // Itens recebidos fora do pedido não dependem do pedido: a sincronização os preserva.
      if (existingItem.added_outside_order) continue;
      if (!newProductIds.has(existingItem.product_id as string) && !existingItem.removed_from_order) {
        await tx`
          UPDATE store_delivery_conference_items
          SET removed_from_order = true, updated_at = now()
          WHERE id = ${existingItem.id}::uuid
        `;
        removed += 1;
      }
    }

    const [{ totalCount, verifiedCount }] = await tx<{ totalCount: number; verifiedCount: number }[]>`
      SELECT
        count(*) FILTER (WHERE removed_from_order = false)::int AS "totalCount",
        count(*) FILTER (
          WHERE removed_from_order = false
            AND (is_unreceived = true OR (received_weight_kg IS NOT NULL AND received_weight_kg > 0))
        )::int AS "verifiedCount"
      FROM store_delivery_conference_items
      WHERE conference_id = ${params.conferenceId}::uuid
    `;

    await tx`
      UPDATE store_delivery_conferences
      SET
        order_id = ${currentOrder.id}::uuid,
        order_revision = ${currentOrder.revision},
        total_items = ${totalCount},
        verified_items = ${verifiedCount},
        version = version + 1,
        reconciled_at = now(),
        reconciled_by = ${params.userId}::uuid,
        updated_at = now()
      WHERE id = ${params.conferenceId}::uuid
    `;

    await tx`
      INSERT INTO audit_events (
        id, actor_id, action, entity_type, entity_id, metadata, created_at
      ) VALUES (
        gen_random_uuid(),
        ${params.userId}::uuid,
        'store_delivery_conference.reconcile',
        'store_delivery_conferences',
        ${params.conferenceId},
        ${JSON.stringify({
          storeId: params.storeId,
          previousOrderId: conf.order_id,
          previousOrderRevision: conf.order_revision,
          newOrderId: currentOrder.id,
          newOrderRevision: currentOrder.revision,
          itemsAdded: added,
          itemsRemoved: removed,
          itemsRestored: updated,
        })}::jsonb,
        now()
      )
    `;

    return conf.purchase_cycle_date as string;
  });

  return getStoreConference(params.storeId, cycleDate);
}

/**
 * Encerra (cancela) uma conferência em andamento cujo pedido foi cancelado sem
 * nenhuma revisão substituta - não há pedido para conferir. Não apaga nada: os
 * itens e a pesagem já registrada permanecem no banco para auditoria; o
 * encerramento fica rastreável (cancelled_at/cancelled_by/cancellation_reason),
 * no mesmo espírito do cancelamento lógico já usado em `orders`.
 */
export async function cancelConferenceWithoutReplacementOrder(params: {
  conferenceId: string;
  storeId: string;
  userId: string;
  reason?: string;
}): Promise<{ header: ConferenceHeader; items: ConferenceItem[] } | null> {
  const { sql } = database();

  const cycleDate = await sql.begin(async (tx) => {
    const [conf] = await tx`
      SELECT id, status, order_id, purchase_cycle_date::text AS purchase_cycle_date
      FROM store_delivery_conferences
      WHERE id = ${params.conferenceId}::uuid
        AND store_id = ${params.storeId}::uuid
      FOR UPDATE
    `;

    if (!conf) {
      throw new ConferenceValidationError("Conferência não encontrada para esta loja.");
    }

    if (conf.status !== "IN_PROGRESS") {
      throw new ConferenceValidationError("Esta conferência não está em andamento e não pode ser cancelada por esta via.");
    }

    // Reconfirma dentro da transação: só cancela por esta via quando realmente
    // não existe pedido vigente. Se existir, a operação correta é reconciliar.
    const [currentOrder] = await tx`
      SELECT id
      FROM orders
      WHERE store_id = ${params.storeId}::uuid
        AND purchase_cycle_date = ${conf.purchase_cycle_date}::date
        AND cancelled_at IS NULL
      ORDER BY revision DESC
      LIMIT 1
    `;

    if (currentOrder) {
      throw new ConferenceValidationError(
        "Existe um pedido vigente para este ciclo; sincronize a conferência em vez de cancelá-la."
      );
    }

    const reason = params.reason?.trim() || "Pedido da loja cancelado sem revisão substituta para este ciclo.";

    await tx`
      UPDATE store_delivery_conferences
      SET
        status = 'CANCELLED',
        cancelled_at = now(),
        cancelled_by = ${params.userId}::uuid,
        cancellation_reason = ${reason},
        version = version + 1,
        updated_at = now()
      WHERE id = ${params.conferenceId}::uuid
    `;

    await tx`
      INSERT INTO audit_events (
        id, actor_id, action, entity_type, entity_id, metadata, created_at
      ) VALUES (
        gen_random_uuid(),
        ${params.userId}::uuid,
        'store_delivery_conference.cancel',
        'store_delivery_conferences',
        ${params.conferenceId},
        ${JSON.stringify({
          storeId: params.storeId,
          previousOrderId: conf.order_id,
          reason,
        })}::jsonb,
        now()
      )
    `;

    return conf.purchase_cycle_date as string;
  });

  return getStoreConference(params.storeId, cycleDate);
}

async function lockOpenConference(
  tx: postgres.TransactionSql,
  params: { conferenceId: string; storeId: string; expectedVersion: number },
) {
  const [conf] = await tx`
    SELECT id, status, version, purchase_cycle_date::text AS purchase_cycle_date
    FROM store_delivery_conferences
    WHERE id = ${params.conferenceId}::uuid
      AND store_id = ${params.storeId}::uuid
    FOR UPDATE
  `;
  if (!conf) throw new ConferenceValidationError("Conferência não encontrada para esta loja.");
  if (conf.status !== "IN_PROGRESS") {
    throw new ConferenceValidationError(
      conf.status === "CANCELLED"
        ? "Esta conferência foi cancelada e não permite alterações."
        : "Esta conferência já está finalizada e não permite alterações."
    );
  }
  if (conf.version !== params.expectedVersion) {
    throw new ConferenceValidationError(
      "Esta conferência foi atualizada por outra sessão desde o seu último carregamento. Atualize a página antes de continuar."
    );
  }
  return conf as { id: string; status: string; version: number; purchase_cycle_date: string };
}

async function refreshConferenceCounters(
  tx: postgres.TransactionSql,
  conferenceId: string,
): Promise<number> {
  const [{ totalCount, verifiedCount }] = await tx<{ totalCount: number; verifiedCount: number }[]>`
    SELECT
      count(*) FILTER (WHERE removed_from_order = false)::int AS "totalCount",
      count(*) FILTER (
        WHERE removed_from_order = false
          AND (is_unreceived = true OR (received_weight_kg IS NOT NULL AND received_weight_kg > 0))
      )::int AS "verifiedCount"
    FROM store_delivery_conference_items
    WHERE conference_id = ${conferenceId}::uuid
  `;
  const [{ version }] = await tx<{ version: number }[]>`
    UPDATE store_delivery_conferences
    SET total_items = ${totalCount}, verified_items = ${verifiedCount}, version = version + 1, updated_at = now()
    WHERE id = ${conferenceId}::uuid
    RETURNING version
  `;
  return version;
}

/**
 * Lança na conferência um produto que chegou sem constar no pedido da loja
 * (enviado pelo comprador por conta própria ou por erro do fornecedor). O item
 * entra já pesado, com quantidade pedida 0 e marcado com quem lançou e quando.
 */
export async function addOutsideOrderItem(params: {
  conferenceId: string;
  storeId: string;
  userId: string;
  expectedVersion: number;
  productId: string;
  receivedWeightKg: number;
}): Promise<{ item: ConferenceItem; version: number }> {
  const { sql } = database();
  if (!(params.receivedWeightKg > 0)) {
    throw new ConferenceValidationError("Informe o peso recebido (maior que zero) do item fora do pedido.");
  }
  validateReceivedWeight(params.receivedWeightKg);

  return await sql.begin(async (tx) => {
    await lockOpenConference(tx, params);

    const [product] = await tx`
      SELECT id, erp_code, name, purchase_format, unit, photo_key, photo_updated_at::text AS photo_updated_at
      FROM products
      WHERE id = ${params.productId}::uuid AND active = true
    `;
    if (!product) throw new ConferenceValidationError("Produto não encontrado no catálogo ativo.");

    const [existing] = await tx`
      SELECT id, removed_from_order
      FROM store_delivery_conference_items
      WHERE conference_id = ${params.conferenceId}::uuid AND product_id = ${params.productId}::uuid
    `;
    if (existing && !existing.removed_from_order) {
      throw new ConferenceValidationError(
        `${product.name} já está nesta conferência. Pese o item na lista em vez de lançá-lo de novo.`
      );
    }

    const unit = product.purchase_format || product.unit || "CX";
    const [row] = existing
      ? await tx`
          UPDATE store_delivery_conference_items
          SET ordered_quantity = 0, ordered_unit = ${unit}, removed_from_order = false,
              added_outside_order = true, added_by = ${params.userId}::uuid, added_at = now(),
              received_weight_kg = ${params.receivedWeightKg}, is_unreceived = false,
              checked_at = now(), checked_by = ${params.userId}::uuid, updated_at = now()
          WHERE id = ${existing.id}::uuid
          RETURNING id, added_at::text AS added_at, checked_at::text AS checked_at
        `
      : await tx`
          INSERT INTO store_delivery_conference_items (
            conference_id, product_id, ordered_quantity, ordered_unit, received_weight_kg, is_unreceived,
            checked_at, checked_by, added_outside_order, added_by, added_at
          ) VALUES (
            ${params.conferenceId}::uuid, ${params.productId}::uuid, 0, ${unit}, ${params.receivedWeightKg}, false,
            now(), ${params.userId}::uuid, true, ${params.userId}::uuid, now()
          )
          RETURNING id, added_at::text AS added_at, checked_at::text AS checked_at
        `;

    const version = await refreshConferenceCounters(tx, params.conferenceId);

    const [user] = await tx`SELECT name FROM users WHERE id = ${params.userId}::uuid`;

    await tx`
      INSERT INTO audit_events (id, actor_id, action, entity_type, entity_id, metadata, created_at)
      VALUES (
        gen_random_uuid(), ${params.userId}::uuid, 'store_delivery_conference.add_outside_order_item',
        'store_delivery_conferences', ${params.conferenceId},
        ${JSON.stringify({
          storeId: params.storeId,
          productId: params.productId,
          erpCode: product.erp_code,
          productName: product.name,
          receivedWeightKg: params.receivedWeightKg,
        })}::jsonb,
        now()
      )
    `;

    return {
      version,
      item: {
        id: row.id,
        conferenceId: params.conferenceId,
        productId: params.productId,
        erpCode: product.erp_code,
        productName: product.name,
        photoKey: product.photo_key,
        photoUpdatedAt: product.photo_updated_at,
        orderedQuantity: 0,
        orderedUnit: unit,
        receivedWeightKg: params.receivedWeightKg,
        isUnreceived: false,
        checkedAt: row.checked_at,
        checkedBy: params.userId,
        checkerName: user?.name ?? null,
        addedOutsideOrder: true,
        addedAt: row.added_at,
        addedByName: user?.name ?? null,
      },
    };
  });
}

/**
 * Retira da conferência um item lançado fora do pedido por engano. Não apaga o
 * registro: ele fica marcado como retirado, com auditoria.
 */
export async function removeOutsideOrderItem(params: {
  conferenceId: string;
  storeId: string;
  userId: string;
  expectedVersion: number;
  productId: string;
}): Promise<{ version: number }> {
  const { sql } = database();

  return await sql.begin(async (tx) => {
    await lockOpenConference(tx, params);

    const [item] = await tx`
      SELECT id, added_outside_order, removed_from_order
      FROM store_delivery_conference_items
      WHERE conference_id = ${params.conferenceId}::uuid AND product_id = ${params.productId}::uuid
    `;
    if (!item || item.removed_from_order) {
      throw new ConferenceValidationError("Item não encontrado nesta conferência.");
    }
    if (!item.added_outside_order) {
      throw new ConferenceValidationError(
        "Somente itens lançados fora do pedido podem ser retirados. Para itens do pedido, use “Não recebido”."
      );
    }

    await tx`
      UPDATE store_delivery_conference_items
      SET removed_from_order = true, updated_at = now()
      WHERE id = ${item.id}::uuid
    `;

    const version = await refreshConferenceCounters(tx, params.conferenceId);

    await tx`
      INSERT INTO audit_events (id, actor_id, action, entity_type, entity_id, metadata, created_at)
      VALUES (
        gen_random_uuid(), ${params.userId}::uuid, 'store_delivery_conference.remove_outside_order_item',
        'store_delivery_conferences', ${params.conferenceId},
        ${JSON.stringify({ storeId: params.storeId, productId: params.productId })}::jsonb,
        now()
      )
    `;

    return { version };
  });
}
