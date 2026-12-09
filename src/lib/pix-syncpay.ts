// Confirmação dos Pix da SyncPay, usada pelo webhook e pela conferência
// periódica. A fonte da verdade é sempre a consulta na SyncPay pelo
// identificador; o crédito usa o valor do nosso banco e só acontece uma vez
// (confirmarPagamento só credita pagamento ainda "pendente").
import "server-only";
import { sql, ensureSchema } from "./db";
import { confirmarPagamento } from "./carteira";
import { consultarTransacao } from "./syncpay";
import { audit } from "./audit";
import { brl } from "./format";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Status da SyncPay que encerram a cobrança sem pagamento.
const FALHOU = new Set(["failed", "refused", "three_ds_failed"]);

// Devolve false se a SyncPay não respondeu (quem chamou tenta de novo depois).
export async function processarPixSyncPay(identificador: string, origem: "webhook" | "conferencia"): Promise<boolean> {
  if (!UUID.test(identificador)) return true;
  await ensureSchema();
  const [p] = await sql<{ id: number; valor_centavos: number; status: string }[]>`
    SELECT id, valor_centavos, status FROM pagamentos WHERE provedor = 'syncpay' AND provedor_id = ${identificador}`;
  // Cobrança que não é nossa (outro produto da conta): nada a fazer.
  if (!p) return true;

  let t;
  try {
    t = await consultarTransacao(identificador);
  } catch (e) {
    console.error("[syncpay] falha ao consultar transação:", e instanceof Error ? e.message : e);
    return false;
  }

  if (t.status === "completed") {
    if (t.valorCentavos !== p.valor_centavos) {
      if (p.status === "pendente") {
        await audit("syncpay", "pix_valor_divergente", "pagamento", p.id, `esperado ${brl(p.valor_centavos)}, recebido ${brl(t.valorCentavos)}`);
      }
    } else if (await confirmarPagamento(p.id)) {
      await audit("syncpay", "pix_pago", "pagamento", p.id, `${brl(p.valor_centavos)} (${origem})`);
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

// Reserva para quando o aviso da SyncPay não chega: confere os Pix pendentes
// das últimas 24 h. Os mais novos a cada rodada; os que passaram de 30 min,
// no máximo a cada 10 min (a SyncPay não expira cobrança, o motorista pode
// pagar o QR depois).
let rodando = false;
export async function conferirPixPendentes(): Promise<void> {
  if (rodando || !process.env.SYNCPAY_CLIENT_ID?.trim()) return;
  rodando = true;
  try {
    await ensureSchema();
    const minuto = new Date().getMinutes();
    const pendentes = await sql<{ provedor_id: string }[]>`
      SELECT provedor_id FROM pagamentos
      WHERE provedor = 'syncpay' AND status = 'pendente' AND provedor_id IS NOT NULL
        AND criado_em > now() - interval '24 hours'
        AND (criado_em > now() - interval '30 minutes' OR ${minuto % 10 < 2})
      ORDER BY id DESC LIMIT 30`;
    for (const { provedor_id } of pendentes) {
      await processarPixSyncPay(provedor_id, "conferencia");
    }
  } catch (e) {
    console.error("[syncpay] conferência dos pendentes:", e instanceof Error ? e.message : e);
  } finally {
    rodando = false;
  }
}
