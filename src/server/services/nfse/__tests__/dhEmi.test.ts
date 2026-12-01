import { describe, it, expect, vi } from "vitest";

vi.mock("../../../db", () => ({ db: {} }));

import { calcularDhEmi } from "../emitir";

describe("calcularDhEmi (E0008: dhEmi ≤ dhProc da Sefin)", () => {
  it("usa o relógio informado menos a folga", () => {
    const agora = Date.parse("2026-12-01T11:06:00Z");
    expect(calcularDhEmi("12/2026", agora, 60_000).toISOString()).toBe("2026-12-01T11:05:00.000Z");
  });

  it("não recua para antes do 1º dia da competência (00:00 Brasília)", () => {
    const agora = Date.parse("2026-12-01T03:00:30Z"); // 00:00:30 de 01/12 em Brasília
    expect(calcularDhEmi("12/2026", agora, 60_000).toISOString()).toBe("2026-12-01T03:00:00.000Z");
  });

  it("competência anterior: só aplica a folga", () => {
    const agora = Date.parse("2026-12-01T03:00:30Z");
    expect(calcularDhEmi("11/2026", agora, 60_000).toISOString()).toBe("2026-12-01T02:59:30.000Z");
  });

  it("nunca fica depois do 'agora' da Sefin", () => {
    const agora = Date.parse("2026-12-15T12:00:00Z");
    expect(calcularDhEmi("12/2026", agora, 60_000).getTime()).toBeLessThanOrEqual(agora);
  });
});
