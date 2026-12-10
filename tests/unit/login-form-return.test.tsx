// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

const { replace, signInWithPassword } = vi.hoisted(() => ({
  replace: vi.fn(),
  signInWithPassword: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace, refresh: vi.fn() }),
}));

vi.mock("../../lib/supabase", () => ({
  getBrowserSupabase: () => ({ auth: { signInWithPassword } }),
}));

import { LoginForm } from "../../components/LoginForm";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("formulário de login", () => {
  it("retorna para a ficha originalmente solicitada após sincronizar a sessão", async () => {
    signInWithPassword.mockResolvedValue({
      data: { session: { access_token: "access-token" } },
      error: null,
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 })));

    render(<LoginForm dashboardReturnPath="/dashboard/diagnosticos/case-123" />);

    fireEvent.change(screen.getByLabelText(/e-mail profissional/i), { target: { value: "consultora@example.com" } });
    fireEvent.change(screen.getByPlaceholderText("Sua senha"), { target: { value: "senha-segura" } });
    fireEvent.submit(screen.getByRole("button", { name: /entrar no dashboard/i }).closest("form")!);

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/dashboard/diagnosticos/case-123"));
  });
});
