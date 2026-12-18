import { redirect } from "next/navigation";
import { requirePrincipal } from "@/modules/identity/session";
import { hasPermission } from "@/modules/identity/domain";
import { listStoresForFilters } from "@/modules/identity/repository";
import { loadLossDashboardData, parseOpenItem } from "@/modules/purchasing/losses/dashboard-data";
import { LossDashboardWorkspace, DEFAULT_LOSS_PAGE_SIZE, parseLossView } from "@/modules/purchasing/losses/loss-dashboard-workspace";

export const dynamic = "force-dynamic";

export default async function CompradorLossesPage({
  searchParams,
}: {
  searchParams: Promise<{ storeId?: string; startDate?: string; endDate?: string; search?: string; limit?: string; ver?: string; item?: string }>;
}) {
  const principal = await requirePrincipal();

  if (!hasPermission(principal, "perdas:consultar")) {
    redirect("/sem-acesso");
  }

  const params = await searchParams;
  const stores = await listStoresForFilters();

  const filters = {
    storeId: params.storeId || undefined,
    startDate: params.startDate || undefined,
    endDate: params.endDate || undefined,
    search: params.search || undefined,
  };

  const pageSize = Number(params.limit) > 0 ? Number(params.limit) : DEFAULT_LOSS_PAGE_SIZE;

  // Abre nas perdas agrupadas por item; a chave mostra cada lançamento.
  const view = parseLossView(params.ver, "itens");
  const openItem = parseOpenItem(params.item);
  const { kpis, totalMatching, losses, groups, itemLosses } = await loadLossDashboardData(filters, view, pageSize, openItem);

  return (
    <LossDashboardWorkspace
      basePath="/comprador/perdas"
      stores={stores.map((s) => ({ id: s.id, name: s.name }))}
      losses={losses}
      kpis={kpis}
      totalMatching={totalMatching}
      pageSize={pageSize}
      filters={filters}
      canCancel={hasPermission(principal, "perdas:excluir")}
      view={view}
      defaultView="itens"
      groups={groups}
      openItem={openItem}
      itemLosses={itemLosses}
    />
  );
}
