// Confirmação dos Pix da SyncPay, usada pelo webhook e pela conferência
// periódica. A fonte da verdade é sempre a consulta na SyncPay pelo
// identificador; o crédito usa o valor do nosso banco e só acontece uma vez
// (confirmarPagamento só credita pagamento ainda "pendente").
//
// Incidente de 12/2026: a SyncPay parou de entregar os avisos e os Pix pagos
// ficaram sem crédito por dias, sem ninguém saber. Por isso: (1) a conferência
// credita sozinha o que o aviso não trouxe; (2) quando isso acontece, abre um
// aviso no sino da equipe, que se fecha sozinho quando um aviso da SyncPay
// voltar a confirmar um Pix.
import "server-only";
import { sql, ensureSchema } from "./db";
import { confirmarPagamento } from "./carteira";
import { consultarTransacao } from "./syncpay";
import { audit } from "./audit";
import { abrirAviso, resolverAviso } from "./avisos";
import { brl } from "./format";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const AVISO_WEBHOOK = "syncpay_sem_aviso";

// Status da SyncPay que encerram a cobrança sem pagamento.
const FALHOU = new Set(["failed", "refused", "three_ds_failed"]);

// Tempo que a conferência dá ao aviso da SyncPay antes de creditar por conta
// própria (a SyncPay tenta de novo em 30, 60 e 120 s).
const CARENCIA_MS = 4 * 60_000;
const vistoPago = new Map<string, number>();

// Pix criados antes da troca para o aviso novo (09/12/2026) não são creditados
// automaticamente: os pagos nesse período (93 e 94) já receberam crédito à mão
// pela operação e, por decisão do André, os registros antigos não são mexidos.
// Sem este corte, a conferência creditaria de novo.
const CORTE = new Date("2026-12-09T16:00:00Z");

type Origem = "webhook" | "conferencia";

// Devolve false se a SyncPay não respondeu (quem chamou tenta de novo depois).
export async function processarPixSyncPay(identificador: string, origem: Origem): Promise<boolean> {
  if (!UUID.test(identificador)) return true;
  await ensureSchema();
  const [p] = await sql<{ id: number; valor_centavos: number; status: string; criado_em: Date }[]>`
    SELECT id, valor_centavos, status, criado_em FROM pagamentos WHERE provedor = 'syncpay' AND provedor_id = ${identificador}`;
  // Cobrança que não é nossa (outro produto da conta) ou anterior ao corte: nada a fazer.
  if (!p || p.criado_em < CORTE) return true;

  let t;
  try {
    t = await consultarTransacao(identificador);
  } catch (e) {
    console.error("[syncpay] falha ao consultar transação:", e instanceof Error ? e.message : e);
    return false;
  }

  if (t.status === "completed") {
    if (origem === "webhook") {
      // O aviso está chegando: fecha o alerta, se houver.
      vistoPago.delete(identificador);
      await resolverAviso(AVISO_WEBHOOK, {});
    } else if (p.status === "pendente") {
      const primeiraVez = vistoPago.get(identificador) ?? Date.now();
      vistoPago.set(identificador, primeiraVez);
      if (Date.now() - primeiraVez < CARENCIA_MS) return true; // ainda dá tempo do aviso chegar
    }
    if (t.valorCentavos !== p.valor_centavos) {
      if (p.status === "pendente") {
        await audit("syncpay", "pix_valor_divergente", "pagamento", p.id, `esperado ${brl(p.valor_centavos)}, recebido ${brl(t.valorCentavos)}`);
      }
    } else if (await confirmarPagamento(p.id)) {
      vistoPago.delete(identificador);
      await audit("syncpay", "pix_pago", "pagamento", p.id, `${brl(p.valor_centavos)} (${origem})`);
      if (origem === "conferencia") {
        console.warn(`[syncpay] Pix do pagamento ${p.id} creditado pela conferência: o aviso da SyncPay não chegou`);
        await abrirAviso(
          AVISO_WEBHOOK, {},
          "Aviso de Pix da SyncPay não está chegando",
          `O Pix do pagamento #${p.id} foi creditado pela conferência automática (o crédito saiu certo, com alguns minutos de atraso). Avise a Logos para conferir o webhook na SyncPay.`,
        );
      }
    }
  } else if (FALHOU.has(t.status)) {
    await sql`UPDATE pagamentos SET status = 'cancelado' WHERE id = ${p.id} AND status = 'pendente'`;
  } else if (t.status === "refunded" || t.status === "med" || t.status === "chargeback") {
    // Estorno ou contestação depois do crédito: o saldo não é mexido sozinho;
    // fica no registro para a operação decidir (ajuste no painel). Só o aviso
    // registra, para a conferência não repetir o registro.
    if (p.status === "pago" && origem === "webhook") {
      await audit("syncpay", t.status === "refunded" ? "pix_estornado" : "pix_contestado", "pagamento", p.id, brl(p.valor_centavos));
    }
  }
  return true;
}

// Reserva para quando o aviso da SyncPay não chega: confere os Pix pendentes.
// Os da última hora a cada rodada (2 min); os de até 7 dias, a cada ~10 min
// (a SyncPay não expira cobrança, o motorista pode pagar o QR depois).
let rodando = false;
export async function conferirPixPendentes(): Promise<void> {
  if (rodando || !process.env.SYNCPAY_CLIENT_ID?.trim()) return;
  rodando = true;
  try {
    await ensureSchema();
    const rodadaLonga = new Date().getMinutes() % 10 < 2;
    const pendentes = await sql<{ provedor_id: string }[]>`
      SELECT provedor_id FROM pagamentos
      WHERE provedor = 'syncpay' AND status = 'pendente' AND provedor_id IS NOT NULL
        AND criado_em > now() - interval '7 days' AND criado_em >= ${CORTE}
        AND (criado_em > now() - interval '1 hour' OR ${rodadaLonga})
      ORDER BY id DESC LIMIT 40`;
    for (const { provedor_id } of pendentes) {
      await processarPixSyncPay(provedor_id, "conferencia");
    }
    // Memória da carência não cresce sem fim.
    for (const [id, quando] of vistoPago) if (Date.now() - quando > 24 * 3600_000) vistoPago.delete(id);
  } catch (e) {
    console.error("[syncpay] conferência dos pendentes:", e instanceof Error ? e.message : e);
  } finally {
    rodando = false;
  }
}
