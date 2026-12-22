import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireConsultant,
  enforceRateLimit,
  writeAudit,
  caseClient,
  getOperationalConfig,
  createFormToken,
  hashFormToken,
  sendFinalDiagnosticWithPdf,
  getReportData,
  generateReportPdf,
} = vi.hoisted(() => ({
  requireConsultant: vi.fn(),
  enforceRateLimit: vi.fn(),
  writeAudit: vi.fn(),
  caseClient: vi.fn(),
  getOperationalConfig: vi.fn(),
  createFormToken: vi.fn(),
  hashFormToken: vi.fn(),
  sendFinalDiagnosticWithPdf: vi.fn(),
  getReportData: vi.fn(),
  generateReportPdf: vi.fn(),
}));

vi.mock("../../lib/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/api")>(),
  requireConsultant,
  enforceRateLimit,
  writeAudit,
}));
vi.mock("../../lib/cases", () => ({ caseClient }));
vi.mock("../../lib/operational-config.server", () => ({ getOperationalConfig }));
vi.mock("../../lib/tokens", () => ({ createFormToken, hashFormToken }));
vi.mock("../../lib/email", () => ({ sendFinalDiagnosticWithPdf }));
vi.mock("../../lib/report", () => ({ getReportData, generateReportPdf }));

import { POST } from "../../app/api/dashboard/cases/[id]/resend-final-delivery/route";

const caseId = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
  vi.clearAllMocks();
  enforceRateLimit.mockResolvedValue(undefined);
  writeAudit.mockResolvedValue(undefined);
  getOperationalConfig.mockResolvedValue({ reportLinkDays: 30 });
  createFormToken.mockReturnValue("new-report-token");
  hashFormToken.mockReturnValue("a".repeat(64));
  caseClient.mockResolvedValue({
    case: { case_number: "CSF-2026-TESTE" },
    client: { email_normalized: "vitor@example.com" },
  });
  sendFinalDiagnosticWithPdf.mockResolvedValue({ data: { id: "resend-message" }, error: null });
  getReportData.mockResolvedValue({ caseNumber: "CSF-2026-TESTE" });
  generateReportPdf.mockResolvedValue(new Uint8Array([1, 2, 3]));
});

describe("reenvio do resultado final", () => {
  it("gera um novo link e registra o reenvio sem mudar o status do simulador", async () => {
    const caseQuery = {
      select: vi.fn(() => caseQuery),
      eq: vi.fn(() => caseQuery),
      is: vi.fn(() => caseQuery),
      maybeSingle: vi.fn().mockResolvedValue({
        data: { id: caseId, case_number: "CSF-2026-TESTE", status: "sent" },
        error: null,
      }),
    };
    const priorDeliveryQuery = {
      select: vi.fn(() => priorDeliveryQuery),
      eq: vi.fn(() => priorDeliveryQuery),
      order: vi.fn(() => priorDeliveryQuery),
      limit: vi.fn(() => priorDeliveryQuery),
      maybeSingle: vi.fn().mockResolvedValue({
        data: { id: "delivery-old", subject: "Seu resultado", body_snapshot: "Olá!", metadata: { deliveryMethod: "secure_link" } },
        error: null,
      }),
      insert: vi.fn(() => priorDeliveryQuery),
      update: vi.fn(() => priorDeliveryQuery),
      single: vi.fn().mockResolvedValue({
        data: { id: "delivery-new", status: "sent", provider_id: "resend-message", sent_at: "2026-12-21T12:00:00.000Z" },
        error: null,
      }),
    };
    const reviewQuery = {
      select: vi.fn(() => reviewQuery),
      eq: vi.fn(() => reviewQuery),
      order: vi.fn(() => reviewQuery),
      limit: vi.fn(() => reviewQuery),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: "review-1" }, error: null }),
    };
    const tokenQuery = { insert: vi.fn().mockResolvedValue({ error: null }) };
    const admin = {
      from: vi.fn((table: string) => {
        if (table === "diagnostic_cases") return caseQuery;
        if (table === "diagnostic_email_deliveries") return priorDeliveryQuery;
        if (table === "diagnostic_reviews") return reviewQuery;
        if (table === "diagnostic_report_tokens") return tokenQuery;
        throw new Error(`Tabela inesperada: ${table}`);
      }),
    };
    requireConsultant.mockResolvedValue({ admin, user: { id: "consultant-1" } });

    const response = await POST(
      new Request(`http://localhost/api/dashboard/cases/${caseId}/resend-final-delivery`, { method: "POST" }),
      { params: Promise.resolve({ id: caseId }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ delivery: { id: "delivery-new", status: "sent" } });
    expect(tokenQuery.insert).toHaveBeenCalledWith(expect.objectContaining({
      case_id: caseId,
      review_id: "review-1",
      token_hash: "a".repeat(64),
    }));
    expect(sendFinalDiagnosticWithPdf).toHaveBeenCalledWith(expect.objectContaining({
      to: "vitor@example.com",
      subject: "Seu resultado",
      body: "Olá!",
      caseNumber: "CSF-2026-TESTE",
      pdf: undefined,
    }));
    expect(priorDeliveryQuery.insert).toHaveBeenCalledWith(expect.objectContaining({
      case_id: caseId,
      status: "sending",
      metadata: expect.objectContaining({ resent: true, resentFromDeliveryId: "delivery-old" }),
    }));
    expect(priorDeliveryQuery.update).toHaveBeenCalledWith(expect.objectContaining({
      status: "sent",
      provider_id: "resend-message",
    }));
    expect(writeAudit).toHaveBeenCalledWith(admin, expect.objectContaining({ action: "diagnostic.delivery_resent" }));
  });

  it("recria e anexa o PDF quando a entrega original continha o arquivo", async () => {
    const caseQuery = {
      select: vi.fn(() => caseQuery), eq: vi.fn(() => caseQuery), is: vi.fn(() => caseQuery),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: caseId, case_number: "CSF-2026-TESTE", status: "sent" }, error: null }),
    };
    const deliveryQuery = {
      select: vi.fn(() => deliveryQuery), eq: vi.fn(() => deliveryQuery), order: vi.fn(() => deliveryQuery), limit: vi.fn(() => deliveryQuery),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: "delivery-old", subject: "Seu resultado", body_snapshot: "Olá!", metadata: { deliveryMethod: "pdf" } }, error: null }),
      insert: vi.fn(() => deliveryQuery), update: vi.fn(() => deliveryQuery),
      single: vi.fn().mockResolvedValue({ data: { id: "delivery-new", status: "sent", provider_id: "resend-message", sent_at: "2026-12-21T12:00:00.000Z" }, error: null }),
    };
    const reviewQuery = {
      select: vi.fn(() => reviewQuery), eq: vi.fn(() => reviewQuery), order: vi.fn(() => reviewQuery), limit: vi.fn(() => reviewQuery),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: "review-1" }, error: null }),
    };
    const tokenQuery = { insert: vi.fn().mockResolvedValue({ error: null }) };
    const admin = {
      from: vi.fn((table: string) => {
        if (table === "diagnostic_cases") return caseQuery;
        if (table === "diagnostic_email_deliveries") return deliveryQuery;
        if (table === "diagnostic_reviews") return reviewQuery;
        if (table === "diagnostic_report_tokens") return tokenQuery;
        throw new Error(`Tabela inesperada: ${table}`);
      }),
    };
    requireConsultant.mockResolvedValue({ admin, user: { id: "consultant-1" } });

    const response = await POST(
      new Request(`http://localhost/api/dashboard/cases/${caseId}/resend-final-delivery`, { method: "POST" }),
      { params: Promise.resolve({ id: caseId }) },
    );

    expect(response.status).toBe(200);
    expect(getReportData).toHaveBeenCalledWith(admin, caseId);
    expect(generateReportPdf).toHaveBeenCalledWith({ caseNumber: "CSF-2026-TESTE" });
    expect(sendFinalDiagnosticWithPdf).toHaveBeenCalledWith(expect.objectContaining({
      caseNumber: "CSF-2026-TESTE",
      pdf: new Uint8Array([1, 2, 3]),
    }));
  });
});
