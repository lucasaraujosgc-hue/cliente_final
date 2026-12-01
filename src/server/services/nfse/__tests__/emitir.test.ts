import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import * as schema from "../../../schema";
import { NfseError } from "../errors";

const pg = new PGlite();
const testDb = drizzle(pg, { schema });
vi.mock("../../../db", () => ({ db: testDb, pool: {} }));

// Assinatura e validação estrutural têm testes próprios — aqui só a orquestração.
vi.mock("../sign", () => ({
  signDps: (xml: string) => xml.replace("</infDPS>", "</infDPS><Signature>x</Signature>"),
}));
vi.mock("../validate", () => ({ validateDps: () => {}, validatePedRegEvento: () => {} }));
vi.mock("../params", () => ({
  getConvenio: async () => ({ aderente: false, raw: null }),
  getAliquotaParametrizada: async () => null,
}));

// CEP → município: 44001000 é de Feira de Santana (2910800); o resto, São Paulo.
vi.mock("../cnpjLookup", async (orig) => ({
  ...((await orig()) as object),
  lookupCep: async (cep: string) => ({
    cep,
    logradouro: null,
    bairro: null,
    municipio: cep === "44001000" ? "Feira de Santana" : "São Paulo",
    uf: cep === "44001000" ? "BA" : "SP",
    codigoMunicipio: cep === "44001000" ? "2910800" : "3550308",
    fonte: "viacep",
  }),
}));

const cert = { config: { ambiente: "homologacao" }, agent: {}, parsed: { keyPem: "k", certPem: "c", cnpj: "12345678000199" } };
vi.mock("../cert", () => ({ loadClientCertContext: async () => cert }));

const postNfse = vi.fn();
const headDps = vi.fn(async (..._a: any[]) => false);
const consultarDps = vi.fn(async (..._a: any[]) => null);
const consultarNfse = vi.fn(async (..._a: any[]) => null);
vi.mock("../client", () => ({
  emitirNfse: (...a: any[]) => postNfse(...a),
  headDps: (...a: any[]) => headDps(...a),
  consultarDps: (...a: any[]) => consultarDps(...a),
  consultarNfse: (...a: any[]) => consultarNfse(...a),
  agoraSefinMs: () => Date.now(),
  offsetRelogioSefinMs: () => 0,
}));

const { emitirNfse } = await import("../emitir");
const { clients, nfseConfig, nfseAtividades, nfseEmissoes } = schema;

const CLIENT_ID = "22222222-2222-2222-2222-222222222222";
const DRIZZLE = path.join(process.cwd(), "drizzle");
const journal = JSON.parse(fs.readFileSync(path.join(DRIZZLE, "meta", "_journal.json"), "utf8"));

const CHAVE = "35503082212345678000199000000000004226081234567895";
const NFSE_XML = `<?xml version="1.0" encoding="UTF-8"?><NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.00"><infNFSe Id="NFS${CHAVE}"><nNFSe>42</nNFSe><cStat>100</cStat></infNFSe></NFSe>`;

function okResult(over: Record<string, unknown> = {}) {
  return {
    status: 201,
    chaveAcesso: CHAVE,
    idDps: "",
    nfseXml: NFSE_XML,
    alertas: [],
    versaoAplicativo: "SN-1",
    processadoEm: "2026-08-31T09:50:49-03:00",
    raw: {},
    ...over,
  };
}

const input = {
  atividadeId: "",
  tomador: { doc: "11222333000181", nome: "Tomadora SA" } as { doc: string; nome: string } | null,
  descricao: "Serviço de teste",
  valor: 25000,
  competencia: "08/2026",
};

let atividadeId = "";

beforeAll(async () => {
  for (const e of journal.entries) {
    await pg.exec(fs.readFileSync(path.join(DRIZZLE, `${e.tag}.sql`), "utf8"));
  }
}, 60_000);

beforeEach(async () => {
  postNfse.mockReset();
  headDps.mockReset();
  headDps.mockResolvedValue(false);
  await pg.exec(`TRUNCATE clients, nfse_config, nfse_atividades, nfse_emissoes RESTART IDENTITY CASCADE;`);
  await testDb.insert(clients).values({
    id: CLIENT_ID,
    cnpj: "12345678000199",
    name: "ACME LTDA",
    passwordHash: "h",
    regularityStatus: "green",
  });
  await testDb.insert(nfseConfig).values({
    clientId: CLIENT_ID,
    ativo: true,
    ambiente: "homologacao",
    certPath: "/x/cert.pfx",
    codigoMunicipio: "3550308",
    regimeTributario: "simples_nacional",
    serieDps: "00001",
  });
  const [atv] = await testDb
    .insert(nfseAtividades)
    .values({
      clientId: CLIENT_ID,
      nome: "Consulta",
      itemListaServico: "4.16",
      codTributacaoNac: "040160",
      aliquotaIss: 2,
      pTotTribSn: 6,
    })
    .returning();
  atividadeId = atv.id;
  input.atividadeId = atividadeId;
});

describe("emitirNfse — orquestração", () => {
  it("201 com NFS-e utilizável → linha 'emitida' com a chave", async () => {
    postNfse.mockResolvedValueOnce(okResult());
    const row = await emitirNfse(CLIENT_ID, input);
    expect(row.status).toBe("emitida");
    expect(row.chaveAcesso).toBe(CHAVE);
    expect(row.numeroNota).toBe("42");
    expect(row.versaoAplicativo).toBe("SN-1");
  });

  it("rejeição de regra de negócio (422) → linha 'rejeitada' e lança", async () => {
    postNfse.mockRejectedValueOnce(
      new NfseError("Serviço inválido para o município.", { status: 422, reason: "rejeitada", codigo: "E1234" }),
    );
    await expect(emitirNfse(CLIENT_ID, input)).rejects.toThrow(/Serviço inválido/);
    const [row] = await testDb.select().from(nfseEmissoes).where(eq(nfseEmissoes.clientId, CLIENT_ID));
    expect(row.status).toBe("rejeitada");
    expect(row.rejeicaoCodigo).toBe("E1234");
  });

  it("E0008 (relógio adiantado) → tenta 1x de novo com novo nº de DPS, sem gravar a recusa", async () => {
    postNfse
      .mockRejectedValueOnce(
        new NfseError("[E0008] A data de emissão da DPS não pode ser posterior à data do seu processamento.", {
          status: 400,
          reason: "rejeitada",
          codigo: "E0008",
        }),
      )
      .mockResolvedValueOnce(okResult());
    const row = await emitirNfse(CLIENT_ID, input);
    expect(row.status).toBe("emitida");
    expect(postNfse).toHaveBeenCalledTimes(2);
    const rows = await testDb.select().from(nfseEmissoes).where(eq(nfseEmissoes.clientId, CLIENT_ID));
    expect(rows).toHaveLength(1);
  });

  it("E0008 duas vezes → grava 'rejeitada' e lança (sem loop)", async () => {
    const e0008 = () =>
      new NfseError("[E0008] dhEmi posterior", { status: 400, reason: "rejeitada", codigo: "E0008" });
    postNfse.mockRejectedValueOnce(e0008()).mockRejectedValueOnce(e0008());
    await expect(emitirNfse(CLIENT_ID, input)).rejects.toMatchObject({ codigo: "E0008" });
    expect(postNfse).toHaveBeenCalledTimes(2);
    const rows = await testDb.select().from(nfseEmissoes).where(eq(nfseEmissoes.clientId, CLIENT_ID));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("rejeitada");
  });

  it("HTTP 500 / indisponibilidade → linha 'processando' e lança 202", async () => {
    postNfse.mockRejectedValueOnce(
      new NfseError("Falha no processamento.", { status: 502, reason: "sefin_indisponivel" }),
    );
    await expect(emitirNfse(CLIENT_ID, input)).rejects.toMatchObject({ status: 202, reason: "processando" });
    const [row] = await testDb.select().from(nfseEmissoes).where(eq(nfseEmissoes.clientId, CLIENT_ID));
    expect(row.status).toBe("processando");
    expect(row.idDps).toMatch(/^DPS/);
  });

  it("201 sem NFS-e no corpo → 'processando' (anomalia), sem lançar", async () => {
    postNfse.mockResolvedValueOnce(okResult({ nfseXml: "", chaveAcesso: "" }));
    const row = await emitirNfse(CLIENT_ID, input);
    expect(row.status).toBe("processando");
  });

  it("dedupe: reenvio idêntico enquanto há 'processando' não gera 2ª nota", async () => {
    postNfse.mockRejectedValueOnce(
      new NfseError("timeout", { status: 502, reason: "sefin_indisponivel" }),
    );
    await expect(emitirNfse(CLIENT_ID, input)).rejects.toMatchObject({ reason: "processando" });

    // 2ª tentativa: reconcilia a pendente (headDps=false → segue processando) e barra
    await expect(emitirNfse(CLIENT_ID, input)).rejects.toMatchObject({ status: 409, reason: "processando" });
    const rows = await testDb.select().from(nfseEmissoes).where(eq(nfseEmissoes.clientId, CLIENT_ID));
    expect(rows).toHaveLength(1);
    expect(postNfse).toHaveBeenCalledTimes(1);
  });

  it("CNPJ do tomador alfanumérico é preservado como string", async () => {
    postNfse.mockResolvedValueOnce(okResult());
    const row = await emitirNfse(CLIENT_ID, { ...input, tomador: { doc: "12ABC678000D64", nome: "Alfa SA" } });
    expect(row.tomadorDoc).toBe("12ABC678000D64");
  });

  it("sem tomador: emite sem o grupo <toma> e grava sem documento", async () => {
    postNfse.mockResolvedValueOnce(okResult());
    const row = await emitirNfse(CLIENT_ID, { ...input, tomador: null });
    expect(row.status).toBe("emitida");
    expect(row.tomadorDoc).toBeNull();
    expect(String(postNfse.mock.calls[0][2])).not.toContain("<toma>"); // (agent, ambiente, dpsAssinada)
  });

  it("CPF exige o nome; CPF/CNPJ com dígito errado é barrado antes de gastar número", async () => {
    const [antes] = await testDb.select().from(nfseConfig).where(eq(nfseConfig.clientId, CLIENT_ID));
    await expect(emitirNfse(CLIENT_ID, { ...input, tomador: { doc: "52998224725", nome: "" } })).rejects.toMatchObject({ reason: "tomador_nome" });
    await expect(emitirNfse(CLIENT_ID, { ...input, tomador: { doc: "52998224700", nome: "Fulano" } })).rejects.toMatchObject({ reason: "tomador_doc" });
    await expect(emitirNfse(CLIENT_ID, { ...input, tomador: { doc: "98765432000110", nome: "X" } })).rejects.toMatchObject({ reason: "tomador_doc" });
    expect(postNfse).not.toHaveBeenCalled();
    const [cfg] = await testDb.select().from(nfseConfig).where(eq(nfseConfig.clientId, CLIENT_ID));
    expect(cfg.proxNumeroDps).toBe(antes.proxNumeroDps);
  });

  it("evento (item 12) em outra cidade: local da prestação pelo CEP e sem o código municipal", async () => {
    await testDb.update(nfseAtividades).set({ codTributacaoNac: "121201", itemListaServico: "12.12", codTributacaoMun: "408" }).where(eq(nfseAtividades.id, atividadeId));
    postNfse.mockResolvedValueOnce(okResult());
    const row = await emitirNfse(CLIENT_ID, {
      ...input,
      evento: { nome: "Show", dataInicio: "2026-08-20", dataFim: "2026-08-20", cep: "44001000", logradouro: "Praça", numero: "1", bairro: "Centro" },
    });
    expect(row.status).toBe("emitida");
    const dps = String(postNfse.mock.calls[0][2]);
    expect(dps).toContain("<cLocPrestacao>2910800</cLocPrestacao>");
    expect(dps).toContain("<atvEvento><xNome>Show</xNome>");
    expect(dps).not.toContain("<cTribMun>");
  });

  it("obra sem CNO nem endereço é barrada antes de gastar número", async () => {
    await testDb.update(nfseAtividades).set({ codTributacaoNac: "070202", itemListaServico: "7.02" }).where(eq(nfseAtividades.id, atividadeId));
    const [antes] = await testDb.select().from(nfseConfig).where(eq(nfseConfig.clientId, CLIENT_ID));
    await expect(emitirNfse(CLIENT_ID, { ...input, obra: { cep: "44001000" } })).rejects.toMatchObject({ reason: "obra_obrigatoria" });
    expect(postNfse).not.toHaveBeenCalled();
    const [cfg] = await testDb.select().from(nfseConfig).where(eq(nfseConfig.clientId, CLIENT_ID));
    expect(cfg.proxNumeroDps).toBe(antes.proxNumeroDps);
  });
});
