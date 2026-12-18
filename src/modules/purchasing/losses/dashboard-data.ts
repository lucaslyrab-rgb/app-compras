import { aggregateLossesForManagement, countLossesForManagement, groupLossesByProduct, queryLossesForManagement } from "./repository";
import type { LossView } from "./loss-dashboard-workspace";

type Filters = { storeId?: string; startDate?: string; endDate?: string; search?: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Lançamentos exibidos ao abrir um item; um item raramente passa disso no período. */
const OPEN_ITEM_LIMIT = 500;

/** Id do item aberto na visão agrupada (parâmetro "item" da URL), se válido. */
export function parseOpenItem(raw: string | undefined): string | undefined {
  return raw && UUID.test(raw) ? raw : undefined;
}

/**
 * Dados da consulta de perdas. KPIs e agrupamento são calculados no banco sobre
 * TODO o período filtrado; só a lista de lançamentos é paginada (LIMIT).
 * Cada visão lê apenas o que exibe; na visão por item, os lançamentos do item
 * aberto vêm com os mesmos filtros.
 */
export async function loadLossDashboardData(filters: Filters, view: LossView, pageSize: number, openItem?: string) {
  if (view === "itens") {
    const [kpis, groups, itemLosses] = await Promise.all([
      aggregateLossesForManagement(filters),
      groupLossesByProduct(filters),
      openItem ? queryLossesForManagement({ ...filters, productId: openItem }, { limit: OPEN_ITEM_LIMIT }) : Promise.resolve([]),
    ]);
    return { kpis, groups, losses: [], itemLosses, totalMatching: kpis.totalRecords };
  }
  const [kpis, totalMatching, losses] = await Promise.all([
    aggregateLossesForManagement(filters),
    countLossesForManagement(filters),
    queryLossesForManagement(filters, { limit: pageSize }),
  ]);
  return { kpis, groups: null, losses, itemLosses: [], totalMatching };
}
