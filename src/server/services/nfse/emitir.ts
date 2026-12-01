import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db";
import { clients, nfseAtividades, nfseConfig, nfseEmissoes } from "../../schema";
import { normalizeInscricao, isChaveAcesso } from "./inscricao";
import type { NfseEmissaoRow } from "../../types";
import { loadClientCertContext } from "./cert";
import { buildDpsXml, type BuildDpsInput, type DpsTomador, type DpsObra, type DpsEvento } from "./dps";
import { grupoDoServico, issNoLocalDaPrestacao } from "./regras";
import { lookupCep } from "./cnpjLookup";
import { signDps } from "./sign";
import { validateDps } from "./validate";
import { emitirNfse as postNfse, agoraSefinMs, offsetRelogioSefinMs, type Ambiente } from "./client";
import { getConvenio, getAliquotaParametrizada } from "./params";
import { parseNfseXml } from "./nfseXml";
import { reconcileEmissao, pendingEmissoes } from "./reconcile";
import { nfseLog } from "./log";
import { NfseError, notConfigured } from "./errors";
import { resolverTomador, type TomadorInformado } from "./tomador";
import { atualizarFaturamentoNfse } from "../billing";

// Orquestra a emissão: carrega certificado + config + atividade, monta, valida e
// assina a DPS, envia à Sefin Nacional (POST /nfse — síncrono, sucesso = 201) e
// persiste o resultado em nfse_emissoes:
//   'emitida'      — 201 com a NFS-e no corpo, chave de 50 posições e cStat 100
//   'processando'  — envio ambíguo (timeout / rede / HTTP 500 / 201 sem NFS-e);
//                    reconciliado depois por GET /dps/{id} + GET /nfse/{chave}
//   'rejeitada'    — 400 (regra de negócio / esquema) ou certificado inválido
// Nunca reenvia a DPS automaticamente.

// Imprime a rejeição no stdout (EasyPanel/Cloud Run capturam) num bloco
// delimitado, fácil de copiar. A resposta do Sefin (mensagem de erro) sai
// sempre; a DPS assinada só quando NFSE_DEBUG=1 (contém o certificado público
// e todos os dados da nota).
function dumpRejeicao(
  err: NfseError,
  ctx: { idDps: string; ambiente: string; dpsAssinada: string },
): void {
  const L = "═".repeat(64);
  const parts = [
    `\n${L}`,
    `  NFS-e REJEITADA · ${new Date().toISOString()}`,
    `  ambiente : ${ctx.ambiente}`,
    `  idDps    : ${ctx.idDps}`,
    `  url      : ${err.debug?.url ?? "-"}`,
    `  http     : ${err.debug?.httpStatus ?? "-"}`,
    `  reason   : ${err.reason ?? "-"}   codigo: ${err.codigo ?? "-"}`,
    `  motivo   : ${err.motivo || err.message}`,
    `${"─".repeat(64)}`,
    `  RESPOSTA DO SEFIN (corpo cru):`,
    err.debug?.rawBody || "(sem corpo / não capturado — atualize o deploy)",
  ];
  if (process.env.NFSE_DEBUG === "1") {
    parts.push(`${"─".repeat(64)}`, `  DPS ASSINADA ENVIADA:`, ctx.dpsAssinada);
  } else {
    parts.push(
      `${"─".repeat(64)}`,
      `  (defina NFSE_DEBUG=1 no serviço para incluir o XML da DPS aqui)`,
    );
  }
  parts.push(`${L}\n`);
  console.error(parts.join("\n"));
}

export interface EmitirInput {
  atividadeId: string;
  // CNPJ, CPF (+ nome) ou nada (consumidor não identificado). Endereço,
  // telefone e e-mail não são informados: ver services/nfse/tomador.ts.
  tomador?: TomadorInformado | null;
  descricao: string;
  valor: number; // centavos
  competencia?: string;
  // Só quando o código pede (regras.ts grupoDoServico): obra ou evento, com o
  // CEP do local — que também define o local da prestação.
  obra?: DpsObra | null;
  evento?: DpsEvento | null;
  // Serviço com ISS no local da prestação (E1317) feito em outra cidade: o CEP
  // de lá.
  localPrestacaoCep?: string | null;
}

const REG_ESP_TRIB_DEFAULT = "0";

// Município (IBGE) do local da prestação pelo CEP informado na emissão. Obra e
// evento sempre trazem o CEP do local (E0380/E0398 exigem que ele seja do
// município da prestação); nos demais códigos com ISS no local da prestação ele
// é opcional (serviço feito em outra cidade).
async function municipioDoLocal(cod: string, input: EmitirInput): Promise<string | null> {
  const grupo = grupoDoServico(cod);
  const cep =
    grupo === "obra"
      ? input.obra?.cep
      : grupo === "evento"
        ? input.evento?.cep
        : issNoLocalDaPrestacao(cod)
          ? input.localPrestacaoCep
          : null;
  const d = String(cep || "").replace(/\D/g, "");
  if (d.length !== 8) return null;
  const l = await lookupCep(d);
  return l.codigoMunicipio;
}

function competenciaAtual(now = new Date()): string {
  return `${String(now.getMonth() + 1).padStart(2, "0")}/${now.getFullYear()}`;
}

// Alíquota do ISSQN a declarar. Para município conveniado ao Sistema Nacional a
// alíquota é parametrizada pelo município — usamos a da API. Só quando não há
// parametrização (ou a consulta falha) caímos na alíquota configurada pelo
// contador. Best-effort: nunca bloqueia a emissão.
async function resolverAliquota(
  agent: import("https").Agent,
  ambiente: Ambiente,
  codigoMunicipio: string,
  codServico: string,
  competencia: string,
  fallbackPct: number,
): Promise<number> {
  const cod = String(codigoMunicipio || "").replace(/\D/g, "");
  if (cod.length !== 7) return fallbackPct;
  try {
    const conv = await getConvenio(agent, ambiente, cod);
    if (!conv.aderente) return fallbackPct;
    const iso = `${competencia.slice(3)}-${competencia.slice(0, 2)}-01`;
    const param = await getAliquotaParametrizada(agent, ambiente, cod, codServico, iso);
    if (param != null && Number.isFinite(param)) return param;
  } catch (e) {
    nfseLog("warn", "aliquota.param_falhou", {
      municipio: cod,
      msg: e instanceof Error ? e.message : String(e),
    });
  }
  return fallbackPct;
}

// Convênio do município de incidência com o sistema nacional — entra na regra
// do pAliq (regras.ts regraAliquota). `null` = não deu para consultar.
async function convenioAtivo(
  agent: import("https").Agent,
  ambiente: Ambiente,
  codigoMunicipio: string,
): Promise<boolean | null> {
  const cod = String(codigoMunicipio || "").replace(/\D/g, "");
  if (cod.length !== 7) return null;
  try {
    return (await getConvenio(agent, ambiente, cod)).aderente;
  } catch {
    return null;
  }
}

// dhEmi não pode ser posterior ao dhProc da Sefin (E0008). Usamos o relógio
// da Sefin (header Date das respostas — já houve chamadas ao ADN nesta mesma
// emissão, ver resolverAliquota/convenioAtivo) menos uma folga, para absorver
// a resolução de 1 s do header e a latência. Não recua para antes do 1º dia da
// competência (dCompet), para não criar outra inconsistência na virada do mês.
const FOLGA_DHEMI_MS = 60_000;
const FOLGA_DHEMI_RETRY_MS = 120_000;

export function calcularDhEmi(competencia: string, agoraMs: number, folgaMs: number): Date {
  let t = agoraMs - folgaMs;
  const m = competencia.match(/^(\d{2})\/(\d{4})$/);
  if (m) {
    // 00:00 de Brasília (UTC-3) do dia 1 da competência.
    const inicio = Date.UTC(Number(m[2]), Number(m[1]) - 1, 1, 3, 0, 0);
    if (t < inicio && inicio <= agoraMs) t = inicio;
  }
  return new Date(t);
}

export async function emitirNfse(clientId: string, input: EmitirInput): Promise<NfseEmissaoRow> {
  return emitirInterno(clientId, input, false);
}

async function emitirInterno(clientId: string, input: EmitirInput, retryRelogio: boolean): Promise<NfseEmissaoRow> {
  const [client] = await db.select().from(clients).where(eq(clients.id, clientId));
  if (!client) throw new NfseError("Cliente não encontrado.", { status: 404 });

  const [config] = await db.select().from(nfseConfig).where(eq(nfseConfig.clientId, clientId));
  if (!config) throw notConfigured();
  if (!config.ativo) throw new NfseError("Emissão de NFS-e não está ativa para este cliente.", { status: 403 });

  const [atividade] = await db
    .select()
    .from(nfseAtividades)
    .where(and(eq(nfseAtividades.id, input.atividadeId), eq(nfseAtividades.clientId, clientId)));
  if (!atividade || !atividade.ativo) {
    throw new NfseError("Atividade inválida ou inativa.", { status: 400, reason: "atividade_invalida" });
  }

  const ambiente = (config.ambiente === "producao" ? "producao" : "homologacao") as Ambiente;
  const competencia =
    input.competencia && /^\d{2}\/\d{4}$/.test(input.competencia)
      ? input.competencia
      : competenciaAtual();
  const tomador: DpsTomador | null = await resolverTomador(input.tomador, atividade);
  const tomadorDoc = tomador ? normalizeInscricao(tomador.doc) : "";

  // --- dedupe: uma emissão 'processando' recente com os mesmos dados pode ser
  // uma tentativa anterior que o Sefin de fato processou. Reconcilia antes de
  // gerar um novo número.
  for (const p of await pendingEmissoes(clientId)) {
    if (
      p.atividadeId === atividade.id &&
      (p.tomadorDoc || "") === tomadorDoc &&
      p.valorServicos === input.valor &&
      p.competencia === competencia
    ) {
      const r = await reconcileEmissao(clientId, p.id);
      if (r.status === "emitida") return r;
      if (r.status === "processando") {
        throw new NfseError(
          "A emissão anterior desta nota ainda está em processamento no Sefin Nacional. Aguarde alguns instantes e verifique em “Notas emitidas”.",
          { status: 409, reason: "processando" },
        );
      }
      // 'rejeitada' → segue para uma nova emissão
    }
  }

  const cert = await loadClientCertContext(clientId);

  const serie = config.serieDps || "00001";

  const codServico =
    (atividade.codTributacaoNac || "").replace(/\D/g, "") ||
    (atividade.itemListaServico || "").replace(/\D/g, "");
  const aliquotaIss = await resolverAliquota(
    cert.agent,
    ambiente,
    String(config.codigoMunicipio || ""),
    codServico,
    competencia,
    atividade.aliquotaIss || 0,
  );

  // Local da prestação: o do CEP da obra/evento/outra cidade; senão o da
  // atividade; senão (buildDpsXml) o município do prestador.
  const cLocPrestacao = (await municipioDoLocal(codServico, input)) || atividade.municipioIncidencia || null;
  const municipioPrestador = String(config.codigoMunicipio || "").replace(/\D/g, "");
  // ISS devido em outra cidade (E1317): o código municipal da atividade é da
  // cidade do prestador e lá seria recusado (E0314) — vai sem ele (é opcional).
  const issEmOutraCidade = issNoLocalDaPrestacao(codServico) && !!cLocPrestacao && cLocPrestacao !== municipioPrestador;

  const municipioConveniado = await convenioAtivo(
    cert.agent,
    ambiente,
    String((issEmOutraCidade ? cLocPrestacao : null) || atividade.municipioIncidencia || config.codigoMunicipio || ""),
  );

  const dhEmi = calcularDhEmi(competencia, agoraSefinMs(), retryRelogio ? FOLGA_DHEMI_RETRY_MS : FOLGA_DHEMI_MS);
  const dpsInput = {
    ambiente,
    serie,
    competencia,
    dhEmi,
    cLocEmi: String(config.codigoMunicipio || ""),
    cLocPrestacao,
    prestador: {
      cnpj: normalizeInscricao(client.cnpj),
      inscricaoMunicipal: null,
      nome: client.name,
      regimeTributario: (config.regimeTributario as any) || "simples_nacional",
      regEspTrib: config.regimeEspecialTrib || REG_ESP_TRIB_DEFAULT,
      regApTribSN: atividade.regApTribSn,
    },
    tomador,
    servico: {
      cTribNac: atividade.codTributacaoNac,
      cTribMun: issEmOutraCidade ? null : atividade.codTributacaoMun,
      cNBS: atividade.cNbs,
      itemListaServico: atividade.itemListaServico,
      descricao: input.descricao,
      obra: input.obra ?? null,
      evento: input.evento ?? null,
    },
    valores: {
      valorServicosCentavos: input.valor,
      // Na DPS vale a alíquota cadastrada na atividade (no Simples com retenção é a
      // parcela de ISS da faixa, não a alíquota cheia do município). A resolvida
      // acima (`aliquotaIss`) segue só no registro, para exibição.
      aliquotaIss: atividade.aliquotaIss || 0,
      issRetido: atividade.issRetido,
      tribISSQN: atividade.tribIssqn || "1",
      exigibilidadeIss: atividade.exigibilidadeIss || "1",
      retIrrf: atividade.retIrrf,
      retCsll: atividade.retCsll,
      retInss: atividade.retInss,
      pisCofinsCST: atividade.pisCofinsCst,
      aliqPis: atividade.aliquotaPis,
      aliqCofins: atividade.aliquotaCofins,
      pTotTribSN: atividade.pTotTribSn,
      municipioConveniado,
    },
    ibsCbs:
      atividade.ibsCbsCst && atividade.ibsCbsClassTrib && atividade.ibsCbsCindOp
        ? {
            cst: atividade.ibsCbsCst,
            cClassTrib: atividade.ibsCbsClassTrib,
            cIndOp: atividade.ibsCbsCindOp,
            indDest: atividade.ibsCbsIndDest || "0",
          }
        : null,
  } satisfies Omit<BuildDpsInput, "numero">;

  // Ensaio com número fictício: erro de cadastro (falta o % de tributos do
  // Simples, endereço do tomador, alíquota…) aparece AQUI, antes de consumir um
  // número de DPS e sem deixar linha de emissão para trás.
  buildDpsXml({ ...dpsInput, numero: 1 });

  // Consome o próximo número de DPS de forma atômica.
  const [bumped] = await db
    .update(nfseConfig)
    .set({ proxNumeroDps: sql`${nfseConfig.proxNumeroDps} + 1`, updatedAt: new Date() })
    .where(eq(nfseConfig.clientId, clientId))
    .returning({ prox: nfseConfig.proxNumeroDps });
  if (!bumped) throw new NfseError("Falha ao reservar o número da DPS.", { status: 500 });
  const numeroDps = bumped.prox - 1;

  const built = buildDpsXml({ ...dpsInput, numero: numeroDps });

  const valorIss = Math.round((aliquotaIss / 100) * input.valor);
  const baseRow = {
    clientId,
    atividadeId: atividade.id,
    ambiente,
    competencia,
    valorServicos: input.valor,
    aliquotaIss,
    valorIss,
    descricao: input.descricao,
    tomadorDoc: tomadorDoc || null,
    tomadorNome: tomador?.nome ?? null,
    tomadorEmail: null,
    tomadorTelefone: null,
    tomadorEndereco: (tomador?.endereco ?? null) as any,
    serieDps: serie,
    numeroDps,
    idDps: built.idDps,
    dataEmissao: dhEmi,
    updatedAt: new Date(),
  };

  // Validação estrutural + assinatura + revalidação com a assinatura.
  let dpsAssinada: string;
  try {
    validateDps(built.xml);
    dpsAssinada = signDps(built.xml, built.idDps, cert.parsed.keyPem, cert.parsed.certPem);
    validateDps(dpsAssinada, { requireSignature: true });
  } catch (e) {
    const err = e instanceof NfseError ? e : new NfseError(String((e as any)?.message || e), { status: 500 });
    await db.insert(nfseEmissoes).values({
      ...baseRow,
      status: "rejeitada",
      xmlDps: built.xml,
      rejeicaoMotivo: err.motivo || err.message,
      erroMsg: err.message,
    });
    nfseLog("error", "dps.invalida", { idDps: built.idDps, ambiente, reason: err.reason, msg: err.message });
    throw err;
  }

  const rowBase = { ...baseRow, xmlDps: dpsAssinada };
  const started = Date.now();

  try {
    const result = await postNfse(cert.agent, ambiente, dpsAssinada);
    const info = parseNfseXml(result.nfseXml);
    const chave = (result.chaveAcesso || info.chaveAcesso || "").toUpperCase();
    const usable =
      !!result.nfseXml && isChaveAcesso(chave) && (info.cStat == null || info.cStat === "100");

    if (usable) {
      const [row] = await db
        .insert(nfseEmissoes)
        .values({
          ...rowBase,
          status: "emitida",
          chaveAcesso: chave,
          numeroNota: info.numeroNota,
          xmlNfse: result.nfseXml,
          alertas: (result.alertas.length ? result.alertas : null) as any,
          versaoAplicativo: result.versaoAplicativo,
          sefinProcessadoEm: result.processadoEm ? new Date(result.processadoEm) : null,
        })
        .returning();
      nfseLog("info", "emissao.emitida", {
        idDps: built.idDps,
        ambiente,
        chave,
        nNFSe: info.numeroNota,
        alertas: result.alertas.length,
        ms: Date.now() - started,
      });
      atualizarFaturamentoNfse(clientId);
      return row;
    }

    // 201 sem NFS-e utilizável → anomalia; reconcilia depois.
    const [row] = await db
      .insert(nfseEmissoes)
      .values({
        ...rowBase,
        status: "processando",
        alertas: (result.alertas.length ? result.alertas : null) as any,
        versaoAplicativo: result.versaoAplicativo,
        erroMsg: "Sefin retornou 201 sem a NFS-e utilizável — em reconciliação.",
      })
      .returning();
    nfseLog("warn", "emissao.anomalia_201", {
      idDps: built.idDps,
      ambiente,
      httpStatus: result.status,
      temXml: !!result.nfseXml,
      chaveValida: isChaveAcesso(chave),
    });
    return row;
  } catch (e) {
    const err = e instanceof NfseError ? e : new NfseError(String((e as any)?.message || e), { status: 502 });

    // Dump completo no stdout (EasyPanel) — bloco delimitado, fácil de copiar.
    // Sempre imprime a resposta do Sefin; a DPS assinada só com NFSE_DEBUG=1.
    dumpRejeicao(err, { idDps: built.idDps, ambiente, dpsAssinada });

    // E0008 (dhEmi posterior ao processamento): é o relógio do servidor
    // adiantado, não erro do usuário. A resposta de erro já atualizou o offset
    // do relógio da Sefin — tenta UMA vez de novo com um novo número de DPS
    // (esta DPS foi recusada, não existe no Sefin) sem registrar a recusa.
    if (!retryRelogio && err.codigo === "E0008") {
      nfseLog("warn", "emissao.e0008_retry", {
        idDps: built.idDps,
        ambiente,
        dhEmi: dhEmi.toISOString(),
        offsetRelogioMs: offsetRelogioSefinMs(),
        sefinDate: err.debug?.headers?.date,
      });
      return emitirInterno(clientId, input, true);
    }

    // Rejeição definitiva (regra de negócio / esquema) ou certificado de
    // transmissão inválido: persiste 'rejeitada' e propaga.
    if (err.reason === "rejeitada" || err.reason === "cert_transmissao" || err.status === 422) {
      await db.insert(nfseEmissoes).values({
        ...rowBase,
        status: "rejeitada",
        rejeicaoCodigo: err.codigo || null,
        rejeicaoMotivo: err.motivo || err.message,
        erroMsg: [err.message, err.debug?.rawBody].filter(Boolean).join("\n\n--- resposta Sefin ---\n"),
      });
      nfseLog("warn", "emissao.rejeitada", {
        idDps: built.idDps,
        ambiente,
        reason: err.reason,
        codigo: err.codigo,
        httpStatus: err.debug?.httpStatus,
        body: err.debug?.rawBody,
      });
      throw err;
    }

    // Ambíguo (timeout / rede / HTTP 500): a NFS-e pode ter sido gerada.
    // Persiste 'processando' e sinaliza ao chamador (HTTP 202).
    const [row] = await db
      .insert(nfseEmissoes)
      .values({
        ...rowBase,
        status: "processando",
        erroMsg: err.message,
      })
      .returning();
    nfseLog("warn", "emissao.processando", {
      idDps: built.idDps,
      ambiente,
      reason: err.reason,
      ms: Date.now() - started,
    });
    throw new NfseError(
      "A DPS foi enviada, mas o Sefin Nacional ainda não confirmou. A nota aparecerá em “Notas emitidas” assim que for confirmada — não reemita.",
      { status: 202, reason: "processando", codigo: row.id },
    );
  }
}
