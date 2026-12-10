import { describe, expect, it } from "vitest";
import { getSafeDashboardReturnPath } from "../../lib/dashboard-login-return";

describe("retorno ao dashboard após login", () => {
  it("mantém a ficha solicitada, incluindo parâmetros internos", () => {
    expect(
      getSafeDashboardReturnPath("/dashboard/diagnosticos/case-123?readOnly=1"),
    ).toBe("/dashboard/diagnosticos/case-123?readOnly=1");
  });

  it.each([
    undefined,
    "",
    "/login",
    "https://externo.example/dashboard",
    "//externo.example/dashboard",
    "javascript:alert(1)",
  ])("usa o dashboard como destino seguro para %j", (destination) => {
    expect(getSafeDashboardReturnPath(destination)).toBe("/dashboard");
  });
});
