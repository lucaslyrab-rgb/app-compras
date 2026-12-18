import { aggregateLossesForManagement, countLossesForManagement, groupLossesByProduct, queryLossesForManagement } from "./repository";
import type { LossView } from "./loss-dashboard-workspace";

type Filters = { storeId?: string; startDate?: string; endDate?: string; search?: string };

/**
 * Dados da consulta de perdas. KPIs e agrupamento são calculados no banco sobre
 * TODO o período filtrado; só a lista de lançamentos é paginada (LIMIT).
 * Cada visão lê apenas o que exibe.
 */
export async function loadLossDashboardData(filters: Filters, view: LossView, pageSize: number) {
  if (view === "itens") {
    const [kpis, groups] = await Promise.all([aggregateLossesForManagement(filters), groupLossesByProduct(filters)]);
    return { kpis, groups, losses: [], totalMatching: kpis.totalRecords };
  }
  const [kpis, totalMatching, losses] = await Promise.all([
    aggregateLossesForManagement(filters),
    countLossesForManagement(filters),
    queryLossesForManagement(filters, { limit: pageSize }),
  ]);
  return { kpis, groups: null, losses, totalMatching };
}
