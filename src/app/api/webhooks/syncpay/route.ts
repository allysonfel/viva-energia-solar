// Webhook da SyncPay. Desde 12/2026 a SyncPay parou de entregar os avisos da
// família antiga "cashin"; o aviso atual é a família "transaction"
// (transaction.created / transaction.updated), assinada com HMAC-SHA256:
//   X-SyncPay-Signature: t=<unix>,v1=<hex de HMAC("{t}.{corpo bruto}")>
// com o token do webhook (SYNCPAY_WEBHOOK_SECRET), janela de 300 s.
// O formato antigo (Authorization: Bearer SYNCPAY_WEBHOOK_TOKEN) segue aceito.
// Mesmo autenticado, o corpo não é fonte da verdade: status e valor são
// consultados na SyncPay (lib/pix-syncpay). Repetir o aviso não credita duas vezes.
import { createHash, createHmac, timingSafeEqual } from "crypto";
import { processarPixSyncPay } from "@/lib/pix-syncpay";

export const dynamic = "force-dynamic";

const JANELA_SEG = 300;
const hash = (s: string) => createHash("sha256").update(s).digest();
const iguais = (a: string, b: string) => timingSafeEqual(hash(a), hash(b));

function assinaturaValida(cabecalho: string | null, corpo: string) {
  const segredo = process.env.SYNCPAY_WEBHOOK_SECRET?.trim();
  if (!segredo || !cabecalho) return false;
  const partes = new Map(cabecalho.split(",").map((p) => {
    const i = p.indexOf("=");
    return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as const;
  }));
  const t = partes.get("t") ?? "";
  if (!/^\d{1,12}$/.test(t) || Math.abs(Date.now() / 1000 - Number(t)) > JANELA_SEG) return false;
  const esperado = createHmac("sha256", segredo).update(`${t}.${corpo}`).digest("hex");
  // Pode vir mais de um v1 (troca de segredo): basta um bater.
  const recebidos = cabecalho.split(",").map((p) => p.trim()).filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  return recebidos.some((v) => iguais(v.toLowerCase(), esperado));
}

function tokenAntigoValido(req: Request) {
  const esperado = process.env.SYNCPAY_WEBHOOK_TOKEN?.trim();
  const auth = req.headers.get("authorization");
  if (!esperado || !auth) return false;
  return iguais(auth.replace(/^Bearer\s+/i, ""), esperado);
}

type Aviso = { transaction?: { reference_id?: unknown }; data?: { id?: unknown }; id?: unknown };

export async function POST(req: Request) {
  const texto = await req.text();
  if (texto.length > 64_000) return Response.json({ ok: false }, { status: 413 });
  const assinado = req.headers.has("x-syncpay-signature");
  const ok = assinado ? assinaturaValida(req.headers.get("x-syncpay-signature"), texto) : tokenAntigoValido(req);
  if (!ok) {
    // Sem dado do corpo no log: só o motivo, para achar falha de configuração.
    console.warn(`[syncpay] webhook recusado (401): ${assinado ? "assinatura inválida ou fora da janela" : "token ausente ou errado"}`);
    return Response.json({ ok: false }, { status: 401 });
  }

  let corpo: Aviso | null = null;
  try {
    corpo = JSON.parse(texto);
  } catch {
    return Response.json({ ok: false }, { status: 400 });
  }
  // Família "transaction": transaction.reference_id. Antiga: data.id ou id.
  const id = String(corpo?.transaction?.reference_id ?? (corpo?.data ?? corpo)?.id ?? "");
  const processado = await processarPixSyncPay(id, "webhook");
  // Se a SyncPay não respondeu à consulta, 502 faz ela tentar de novo.
  return processado ? Response.json({ ok: true }) : Response.json({ ok: false }, { status: 502 });
}
