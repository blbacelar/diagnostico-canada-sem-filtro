import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireConsultant,
  getOperationalConfig,
  createFormToken,
  hashFormToken,
  newCaseNumber,
  getCentralClientById,
  sendClientAdjustmentEmail,
} = vi.hoisted(() => ({
  requireConsultant: vi.fn(),
  getOperationalConfig: vi.fn(),
  createFormToken: vi.fn(),
  hashFormToken: vi.fn(),
  newCaseNumber: vi.fn(),
  getCentralClientById: vi.fn(),
  sendClientAdjustmentEmail: vi.fn(),
}));

vi.mock("../../lib/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/api")>(),
  requireConsultant,
}));
vi.mock("../../lib/operational-config.server", () => ({ getOperationalConfig }));
vi.mock("../../lib/tokens", () => ({ createFormToken, hashFormToken }));
vi.mock("../../lib/cases", () => ({ newCaseNumber }));
vi.mock("../../lib/central-client", () => ({ getCentralClientById }));
vi.mock("../../lib/email", () => ({ sendClientAdjustmentEmail }));

import { POST } from "../../app/api/dashboard/cases/[id]/client-adjustment/route";

const sourceCaseId = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
  vi.clearAllMocks();
  getOperationalConfig.mockResolvedValue({ formLinkDays: 14 });
  createFormToken.mockReturnValue("token/seguro");
  hashFormToken.mockReturnValue("a".repeat(64));
  newCaseNumber.mockReturnValue("CSF-2026-AJUSTE1");
  getCentralClientById.mockResolvedValue({ id: "client-1", name: "Cristina", email: "crisovr@hotmail.com" });
  sendClientAdjustmentEmail.mockResolvedValue({ data: { id: "resend-message" }, error: null });
});

describe("solicitação de ajustes ao cliente", () => {
  it("arquiva a versão anterior, cria uma cópia editável e envia o link por e-mail", async () => {
    const sourceQuery = {
      select: vi.fn(() => sourceQuery),
      eq: vi.fn(() => sourceQuery),
      is: vi.fn(() => sourceQuery),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: sourceCaseId, client_id: "client-1" }, error: null }),
    };
    const deliveryInsert = vi.fn().mockResolvedValue({ error: null });
    const rpc = vi.fn().mockResolvedValue({
      data: [{ id: "00000000-0000-4000-8000-000000000002", case_number: "CSF-2026-AJUSTE1" }],
      error: null,
    });
    requireConsultant.mockResolvedValue({
      admin: {
        from: vi.fn((table: string) => table === "diagnostic_cases" ? sourceQuery : { insert: deliveryInsert }),
        rpc,
      },
      user: { id: "consultant-1" },
    });

    const response = await POST(
      new Request(`http://localhost/api/dashboard/cases/${sourceCaseId}/client-adjustment`, { method: "POST" }),
      { params: Promise.resolve({ id: sourceCaseId }) },
    );
    const body = await response.json() as { caseId: string; caseNumber: string; emailSent: boolean };

    expect(response.status).toBe(201);
    expect(body).toEqual({
      caseId: "00000000-0000-4000-8000-000000000002",
      caseNumber: "CSF-2026-AJUSTE1",
      emailSent: true,
    });
    expect(rpc).toHaveBeenCalledWith("create_diagnostic_client_adjustment", expect.objectContaining({
      p_source_case_id: sourceCaseId,
      p_consultant_id: "consultant-1",
      p_case_number: "CSF-2026-AJUSTE1",
      p_token_hash: "a".repeat(64),
    }));
    expect(sendClientAdjustmentEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: "crisovr@hotmail.com",
      caseNumber: "CSF-2026-AJUSTE1",
      token: "token/seguro",
    }));
    expect(deliveryInsert).toHaveBeenCalledWith(expect.objectContaining({
      delivery_type: "client_adjustment_link",
      status: "sent",
    }));
  });
});
