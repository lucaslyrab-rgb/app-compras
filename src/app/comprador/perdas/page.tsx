import { redirect } from "next/navigation";
import { requirePrincipal } from "@/modules/identity/session";
import { hasPermission } from "@/modules/identity/domain";
import { listStoresForFilters } from "@/modules/identity/repository";
import { loadLossDashboardData } from "@/modules/purchasing/losses/dashboard-data";
import { LossDashboardWorkspace, DEFAULT_LOSS_PAGE_SIZE, parseLossView } from "@/modules/purchasing/losses/loss-dashboard-workspace";

export const dynamic = "force-dynamic";

export default async function CompradorLossesPage({
  searchParams,
}: {
  searchParams: Promise<{ storeId?: string; startDate?: string; endDate?: string; search?: string; limit?: string; ver?: string }>;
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

  // Gestor e Comprador abrem na lista de lançamentos; a chave mostra por item.
  const view = parseLossView(params.ver, "lancamentos");
  const { kpis, totalMatching, losses, groups } = await loadLossDashboardData(filters, view, pageSize);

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
      defaultView="lancamentos"
      groups={groups}
    />
  );
}
