import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  admin,
  formTokenFromRequest,
  getAdminSupabase,
  getCentralClientById,
  hasDiagnosticFormAccessForEmail,
  hashFormToken,
  portalTokenFromCookie,
  verifiedPortalStudent,
  auditInsert,
  tokenUpdate,
} = vi.hoisted(() => ({
  admin: { from: vi.fn() },
  formTokenFromRequest: vi.fn(),
  getAdminSupabase: vi.fn(),
  getCentralClientById: vi.fn(),
  hasDiagnosticFormAccessForEmail: vi.fn(),
  hashFormToken: vi.fn(),
  portalTokenFromCookie: vi.fn(),
  verifiedPortalStudent: vi.fn(),
  auditInsert: vi.fn(),
  tokenUpdate: vi.fn(),
}));

vi.mock("../../lib/supabase", () => ({
  getAdminSupabase,
  getSupabaseForAccessToken: vi.fn(),
}));

vi.mock("../../lib/tokens", () => ({
  formTokenFromRequest,
  hashFormToken,
  hashIp: vi.fn(() => "ip-hash"),
}));

vi.mock("../../lib/purchase-window", () => ({ hasDiagnosticFormAccessForEmail }));
vi.mock("../../lib/central-client", () => ({ getCentralClientById }));
vi.mock("../../lib/portal-student", () => ({ portalTokenFromCookie, verifiedPortalStudent }));

import { ApiError, requireFormCase } from "../../lib/api";

function tokenQuery() {
  return {
    select: vi.fn(() => tokenQueryResult),
  };
}

const tokenQueryResult = {
  eq: vi.fn(() => tokenQueryResult),
  maybeSingle: vi.fn(),
};

const tokenUpdateQuery = {
  eq: vi.fn(() => tokenUpdateQuery),
  is: vi.fn(() => Promise.resolve({ error: null })),
};

beforeEach(() => {
  vi.clearAllMocks();
  formTokenFromRequest.mockReturnValue("token-de-formulario-com-tamanho-suficiente");
  hashFormToken.mockReturnValue("a".repeat(64));
  getAdminSupabase.mockReturnValue(admin);
  getCentralClientById.mockResolvedValue({ id: "client-1", name: "Lead Teste", email: "lead@example.com" });
  hasDiagnosticFormAccessForEmail.mockResolvedValue(true);
  portalTokenFromCookie.mockReturnValue(null);
  verifiedPortalStudent.mockResolvedValue(null);
  tokenUpdate.mockReturnValue(tokenUpdateQuery);
  auditInsert.mockResolvedValue({ error: null });
  tokenQueryResult.maybeSingle.mockResolvedValue({
    data: {
      id: "token-1",
      case_id: "case-1",
      expires_at: "2999-01-01T00:00:00.000Z",
      revoked_at: null,
    },
    error: null,
  });
  admin.from.mockImplementation((table: string) => {
    if (table === "diagnostic_access_tokens") {
      return {
        ...tokenQuery(),
        update: tokenUpdate,
      };
    }
    if (table === "diagnostic_cases") {
      return {
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            maybeSingle: vi.fn(() => Promise.resolve({
              data: {
                id: "case-1",
                case_number: "CSF-2026-TESTE",
                status: "client_draft",
                client_id: "client-1",
                submitted_at: null,
                source_metadata: {},
                archived_at: null,
              },
              error: null,
            })),
          })),
        })),
      };
    }
    if (table === "diagnostic_audit_logs") {
      return { insert: auditInsert };
    }
    return {};
  });
});

describe("validação do token do formulário", () => {
  it("mantém o formulário da Mentoria utilizável quando a sessão do portal expira", async () => {
    hasDiagnosticFormAccessForEmail.mockResolvedValue(false);
    admin.from.mockImplementation((table: string) => {
      if (table === "diagnostic_access_tokens") {
        return {
          ...tokenQuery(),
          update: tokenUpdate,
        };
      }
      if (table === "diagnostic_cases") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(() => Promise.resolve({
                data: {
                  id: "case-1",
                  case_number: "CSF-2026-MENTORIA",
                  status: "client_draft",
                  client_id: "client-1",
                  submitted_at: null,
                  source_metadata: { source: "portal_mentoria" },
                  archived_at: null,
                },
                error: null,
              })),
            })),
          })),
        };
      }
      if (table === "diagnostic_audit_logs") return { insert: auditInsert };
      return {};
    });

    await expect(requireFormCase(new Request("http://localhost/api/diagnostics/form-session"))).resolves.toMatchObject({
      caseRow: { id: "case-1", status: "client_draft" },
    });

    expect(hasDiagnosticFormAccessForEmail).not.toHaveBeenCalled();
    expect(tokenUpdate).toHaveBeenCalledWith({ last_used_at: expect.any(String) });
  });

  it("revoga token aparentemente válido quando o cliente não tem compra confirmada", async () => {
    hasDiagnosticFormAccessForEmail.mockResolvedValue(false);

    await expect(requireFormCase(new Request("http://localhost/api/diagnostics/form-session"))).rejects.toMatchObject({
      status: 401,
      code: "INVALID_FORM_TOKEN",
    } satisfies Partial<ApiError>);

    expect(hasDiagnosticFormAccessForEmail).toHaveBeenCalledWith(admin, "lead@example.com");
    expect(tokenUpdate).toHaveBeenCalledWith(expect.objectContaining({ revoked_at: expect.any(String) }));
    expect(auditInsert).toHaveBeenCalledWith(expect.objectContaining({
      case_id: "case-1",
      actor_type: "system",
      action: "diagnostic.form_access_denied_without_purchase",
      metadata: { reason: "purchase_or_test_access_not_found" },
    }));
  });
});
