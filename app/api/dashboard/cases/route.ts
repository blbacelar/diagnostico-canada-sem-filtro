/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase infers nested relation payloads at runtime. */
import { handleApiError, json, requireConsultant } from "../../../../lib/api";
import { decorateCaseLocks } from "../../../../lib/case-lock";
import { getCentralClientsByIds, searchCentralClients } from "../../../../lib/central-client";
import { buildDeliveryWindow, getDashboardInternalDueAt } from "../../../../lib/delivery-window";
import { getMentorshipClientIds, getPurchaseWindowsForClients } from "../../../../lib/purchase-window";

const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 50;
// Delivery dates are derived from the purchase and submission records, so the
// final ordering must happen after those records are joined to the cases.
const MAX_SORT_CANDIDATES = 2_000;
const dateFields = new Set(["purchase", "draft", "submission", "release", "internal_due", "customer_due"]);
const terminalCaseStatuses = new Set(["sent", "cancelled", "archived"]);

function sanitizeSearch(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}\s@._-]/gu, "")
    .trim()
    .slice(0, 120);
}

function parsePositiveInt(value: string | null, fallback: number) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseDateFilter(value: string | null) {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function getDateKey(value: string | null | undefined) {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

function matchesDateRange(value: string | null | undefined, from: string | null, to: string | null) {
  const dateKey = getDateKey(value);
  if (!dateKey) return false;
  return (!from || dateKey >= from) && (!to || dateKey <= to);
}

function getDeliveryPriority(item: { status: string; dashboard_internal_due_at?: string | null }) {
  if (terminalCaseStatuses.has(item.status)) return 3;

  const targetDate = item.dashboard_internal_due_at ? new Date(item.dashboard_internal_due_at) : null;
  if (!targetDate || Number.isNaN(targetDate.getTime())) return 2;

  const today = new Date();
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const startOfTargetDate = new Date(
    targetDate.getFullYear(),
    targetDate.getMonth(),
    targetDate.getDate(),
  ).getTime();

  // An overdue internal target needs attention before today's and future targets.
  if (startOfTargetDate < startOfToday) return 0;
  if (startOfTargetDate === startOfToday) return 1;
  return 2;
}

function sortByDeliveryPriority(items: any[]) {
  return [...items].sort((left, right) => {
    const priorityDifference = getDeliveryPriority(left) - getDeliveryPriority(right);
    if (priorityDifference !== 0) return priorityDifference;

    const leftDueAt = left.dashboard_internal_due_at ? new Date(left.dashboard_internal_due_at).getTime() : Number.POSITIVE_INFINITY;
    const rightDueAt = right.dashboard_internal_due_at ? new Date(right.dashboard_internal_due_at).getTime() : Number.POSITIVE_INFINITY;
    if (leftDueAt !== rightDueAt) return leftDueAt - rightDueAt;

    return new Date(right.updated_at).getTime() - new Date(left.updated_at).getTime();
  });
}

function applyFilters(query: any, search: string, status: string | null, clientIds: string[]) {
  if (status) query.eq("status", status);
  if (search) {
    query.or(`case_number.ilike.%${search}%${clientIds.length ? `,client_id.in.(${clientIds.join(",")})` : ""}`);
  }
  return query;
}

export async function GET(request: Request) {
  try {
    const { admin, user } = await requireConsultant(request);
    const url = new URL(request.url);
    const rawSearch = url.searchParams.get("search") ?? "";
    const search = sanitizeSearch(rawSearch);
    const status = url.searchParams.get("status")?.trim() ?? null;
    const requestedDateField = url.searchParams.get("dateField") ?? "purchase";
    const dateField = dateFields.has(requestedDateField) ? requestedDateField : "purchase";
    const dateFrom = parseDateFilter(url.searchParams.get("dateFrom"));
    const dateTo = parseDateFilter(url.searchParams.get("dateTo"));
    const hasDateFilter = Boolean(dateFrom || dateTo);
    const page = parsePositiveInt(url.searchParams.get("page"), 1);
    const requestedPageSize = parsePositiveInt(url.searchParams.get("pageSize"), DEFAULT_PAGE_SIZE);
    const pageSize = Math.min(MAX_PAGE_SIZE, requestedPageSize);
    const offset = (page - 1) * pageSize;

    let clientIds: string[] = [];
    if (search) {
      const clients = await searchCentralClients(admin, search, 50);
      clientIds = clients.map((item) => item.id);
    }

    const caseSelect = "id,case_number,status,objective,created_at,submitted_at,updated_at,assigned_consultant_id,client_id,mentorship_consultation_scheduled_at,diagnostic_ai_assessments(version,structured_result,status)";
    const dataQuery = applyFilters(
      admin
        .from("diagnostic_cases")
        .select(caseSelect)
        .is("archived_at", null)
        .order("updated_at", { ascending: false })
        .range(0, MAX_SORT_CANDIDATES - 1),
      search,
      status,
      clientIds,
    );
    const { data: allCandidates, error } = await dataQuery;
    if (error) throw error;
    const data = allCandidates ?? [];

    const clientsById = await getCentralClientsByIds(admin, data.map((item: any) => item.client_id));
    const [purchaseWindowsByEmail, mentorshipClientIds] = await Promise.all([
      getPurchaseWindowsForClients(admin, [...clientsById.values()]),
      getMentorshipClientIds(admin, data.map((item: any) => item.client_id)),
    ]);
    const decorated = await decorateCaseLocks(admin, data.map((item: any) => {
      const client = clientsById.get(item.client_id);
      const purchaseWindow = client ? purchaseWindowsByEmail.get(client.email.toLowerCase()) : null;
      const isMentorship = mentorshipClientIds.has(item.client_id);
      const deliveryWindow = buildDeliveryWindow(purchaseWindow, item.submitted_at, new Date(), {
        deliveryRule: isMentorship ? "mentorship_consultation" : "standard",
        mentorshipConsultationScheduledAt: item.mentorship_consultation_scheduled_at,
      });
      return {
      ...item,
      purchase_date: purchaseWindow?.purchaseDate ?? null,
      delivery_release_at: deliveryWindow.deliveryReleaseAt,
      // This date is an internal work target. `delivery_release_at` retains
      // the seven-business-day rule used for the customer and automated send.
      dashboard_internal_due_at: isMentorship
        ? deliveryWindow.mentorshipConsultationScheduledAt
        : getDashboardInternalDueAt(item.submitted_at),
      delivery_rule: deliveryWindow.deliveryRule,
      is_mentorship: isMentorship,
      mentorship_consultation_scheduled_at: deliveryWindow.mentorshipConsultationScheduledAt,
      diagnostic_clients: client
        ? { full_name: client.name, email_display: client.email }
        : null,
      };
    }), user.id);
    const filtered = hasDateFilter
      ? decorated.filter((item: any) => matchesDateRange(
          dateField === "purchase"
            ? item.purchase_date
            : dateField === "customer_due"
              ? item.delivery_release_at
              : dateField === "release" || dateField === "internal_due"
                ? item.dashboard_internal_due_at
                : item.submitted_at,
          dateFrom,
          dateTo,
        ))
      : decorated;
    const sorted = sortByDeliveryPriority(filtered);
    const total = sorted.length;
    const visibleItems = sorted.slice(offset, offset + pageSize);
    const items = visibleItems.map((item: any) => ({
      ...item,
      diagnostic_ai_assessments: [...(item.diagnostic_ai_assessments ?? [])]
        .sort((left: any, right: any) => right.version - left.version)
        .slice(0, 1),
    }));

    const totalPages = Math.max(1, Math.ceil(total / pageSize));

    return json({
      items,
      pagination: {
        page,
        pageSize,
        total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
    });
  } catch (error) {
    return handleApiError(error);
  }
}
