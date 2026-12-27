// Max Streaming — Servidor de pagamentos (Cloudflare Worker)
// Renovação do painel do revendedor (mensalidade) e compra de
// créditos via Pix do Mercado Pago, com baixa automática.
//
// SEPARADO do Max Delivery: Worker próprio, projeto Firebase próprio
// (max-streaming-e26e7) e coleções próprias (streaming_*). Não mistura
// nada com as entregas.
//
// Segredos (Settings > Variables and Secrets do Worker, NUNCA neste
// código, no painel ou no chat):
//   MP_ACCESS_TOKEN   access token de PRODUÇÃO do Mercado Pago
//   FIREBASE_API_KEY  chave web pública do Firebase do streaming
//   ADMIN_EMAIL       e-mail do usuário dedicado do servidor
//                     (ex.: servidor@maxstreaming.app) no Firebase Auth
//                     do projeto max-streaming-e26e7
//   ADMIN_PASSWORD    senha desse usuário (ele também precisa estar
//                     na coleção "admins" do Firestore do streaming)
// Opcionais:
//   FIREBASE_PROJECT_ID  padrão: max-streaming-e26e7
//   WEBHOOK_SECRET       texto secreto seu; vai como ?secret= na
//                        notification_url e é conferido no /webhook
//
// Endpoints:
//   GET  /health
//   POST /criar-pagamento  {tipo:"mensalidade"} ou
//                          {tipo:"creditos", quantidade:N}
//                          (Authorization: Bearer <ID token Firebase>)
//   POST /webhook          (notificação do Mercado Pago)
//   GET  /status?pagamentoId=... (Authorization: Bearer <ID token>)
//
// O valor SEMPRE vem de streaming_config/sistema (preços definidos
// pelo ADM no painel), nunca do navegador do revendedor.

const DEFAULT_PROJECT_ID = "max-streaming-e26e7";
const PIX_EXPIRATION_MS = 30 * 60 * 1000; // QR Pix válido por 30 minutos
const DAY_MS = 86400000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const VALOR_MINIMO_PIX = 1.0;
// Compra de créditos pelo revendedor: quantidade mínima de 5.
// (O ADM adicionar crédito manualmente no painel não passa por aqui
// e não tem esse mínimo.)
export const CREDITO_MINIMO_COMPRA = 5;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}
function errorResponse(message, status) {
  return jsonResponse({ ok: false, erro: message }, status);
}

// ---------------------------------------------------------------------------
// Firestore REST: conversão de valores
// ---------------------------------------------------------------------------

export function toFirestoreValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { integerValue: String(value) }
      : { doubleValue: value };
  }
  return { stringValue: String(value) };
}
export function toFirestoreFields(obj) {
  const fields = {};
  for (const [key, value] of Object.entries(obj)) fields[key] = toFirestoreValue(value);
  return fields;
}
export function fromFirestoreValue(value) {
  if (!value || typeof value !== "object") return null;
  if ("stringValue" in value) return value.stringValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("booleanValue" in value) return value.booleanValue;
  if ("nullValue" in value) return null;
  return null;
}
export function fromFirestoreFields(fields) {
  const obj = {};
  if (!fields || typeof fields !== "object") return obj;
  for (const [key, value] of Object.entries(fields)) obj[key] = fromFirestoreValue(value);
  return obj;
}

// ---------------------------------------------------------------------------
// Helpers puros (exportados para os testes)
// ---------------------------------------------------------------------------

export function formatMpExpiration(date) {
  const brasilia = new Date(date.getTime() - 3 * 60 * 60 * 1000);
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  return (
    `${brasilia.getUTCFullYear()}-${pad(brasilia.getUTCMonth() + 1)}-${pad(brasilia.getUTCDate())}` +
    `T${pad(brasilia.getUTCHours())}:${pad(brasilia.getUTCMinutes())}:${pad(brasilia.getUTCSeconds())}` +
    `.${pad(brasilia.getUTCMilliseconds(), 3)}-03:00`
  );
}

// external_reference = revendedorId|tipo|pagamentoId
export function parseExternalReference(ref) {
  if (typeof ref !== "string") return null;
  const parts = ref.split("|");
  if (parts.length !== 3) return null;
  const [revendedorId, tipo, pagamentoId] = parts;
  if (!ID_PATTERN.test(revendedorId)) return null;
  if (tipo !== "mensalidade" && tipo !== "creditos") return null;
  if (!ID_PATTERN.test(pagamentoId)) return null;
  return { revendedorId, tipo, pagamentoId };
}

// Novo vencimento: soma os dias ao maior entre agora e o vencimento
// atual (renovar antes de vencer não perde os dias já pagos; painel
// vencido renova a partir de hoje).
export function computeNewExpiration(nowMillis, currentExpirationMillis, dias) {
  const base = Math.max(nowMillis, Number(currentExpirationMillis) || 0);
  return base + dias * DAY_MS;
}

export function roundMoney(value) {
  return Math.round(Number(value) * 100) / 100;
}

// Cobrança a partir da config do ADM + tipo pedido. Retorna
// {valor, valorUnitario, dias, quantidade} ou {erro} em português.
// Preço 0/ausente = venda desligada pelo ADM.
export function calcularCobranca(config, tipo, quantidadeBruta) {
  const cfg = config || {};
  if (tipo === "mensalidade") {
    const valor = roundMoney(cfg.mensalidadeValor);
    let dias = Math.floor(Number(cfg.mensalidadeDias));
    if (!Number.isInteger(dias) || dias < 1 || dias > 366) dias = 30;
    if (!Number.isFinite(valor) || valor <= 0)
      return { erro: "O valor da mensalidade ainda não foi definido pelo administrador. Fale com ele para renovar." };
    if (valor < VALOR_MINIMO_PIX)
      return { erro: "O valor da mensalidade está abaixo do mínimo do Pix. Fale com o administrador." };
    return { valor, valorUnitario: valor, dias, quantidade: 0 };
  }
  if (tipo === "creditos") {
    const unitario = roundMoney(cfg.creditoValor);
    const quantidade = Math.floor(Number(quantidadeBruta));
    if (!Number.isFinite(unitario) || unitario <= 0)
      return { erro: "O valor do crédito ainda não foi definido pelo administrador. Fale com ele para comprar." };
    if (!Number.isInteger(quantidade) || quantidade < CREDITO_MINIMO_COMPRA || quantidade > 1000)
      return { erro: "Quantidade mínima de " + CREDITO_MINIMO_COMPRA +
        " créditos. Escolha de " + CREDITO_MINIMO_COMPRA + " a 1000 créditos." };
    const valor = roundMoney(unitario * quantidade);
    if (valor < VALOR_MINIMO_PIX)
      return { erro: "O total ficou abaixo do mínimo do Pix. Aumente a quantidade de créditos." };
    return { valor, valorUnitario: unitario, dias: 0, quantidade };
  }
  return { erro: "Tipo de pagamento inválido. Atualize a página e tente de novo." };
}

// O plano do revendedor precisa bater com o que ele está comprando.
export function planoCompativel(revendedor, tipo) {
  if (!revendedor || revendedor.ativo !== true) return false;
  const semVencimento = revendedor.planoTipo === "sem_vencimento";
  return tipo === "creditos" ? semVencimento : !semVencimento;
}

// ---------------------------------------------------------------------------
// Configuração e autenticação
// ---------------------------------------------------------------------------

function getConfig(env) {
  const config = {
    mpAccessToken: env && env.MP_ACCESS_TOKEN,
    firebaseApiKey: env && env.FIREBASE_API_KEY,
    adminEmail: env && env.ADMIN_EMAIL,
    adminPassword: env && env.ADMIN_PASSWORD,
    projectId: (env && env.FIREBASE_PROJECT_ID) || DEFAULT_PROJECT_ID,
    webhookSecret: (env && env.WEBHOOK_SECRET) || "",
  };
  config.complete = Boolean(
    config.mpAccessToken && config.firebaseApiKey &&
    config.adminEmail && config.adminPassword
  );
  return config;
}

let adminTokenCache = { key: "", token: "", expiresAtMillis: 0 };
export function resetAdminTokenCacheForTests() {
  adminTokenCache = { key: "", token: "", expiresAtMillis: 0 };
}

async function getAdminToken(config) {
  const cacheKey = `${config.projectId}|${config.adminEmail}`;
  const now = Date.now();
  if (adminTokenCache.key === cacheKey && adminTokenCache.token &&
      adminTokenCache.expiresAtMillis > now + 60000) {
    return adminTokenCache.token;
  }
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(config.firebaseApiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: config.adminEmail,
        password: config.adminPassword,
        returnSecureToken: true,
      }),
    }
  );
  if (!res.ok) throw new Error("admin-sign-in-failed");
  const data = await res.json();
  if (!data.idToken) throw new Error("admin-sign-in-failed");
  adminTokenCache = {
    key: cacheKey,
    token: data.idToken,
    expiresAtMillis: now + (Number(data.expiresIn) || 3600) * 1000,
  };
  return data.idToken;
}

async function verifyUserToken(config, request) {
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(config.firebaseApiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: match[1].trim() }),
    }
  );
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const user = data && Array.isArray(data.users) ? data.users[0] : null;
  if (!user || !user.localId) return null;
  return { uid: user.localId, email: user.email || "" };
}

// ---------------------------------------------------------------------------
// Firestore REST
// ---------------------------------------------------------------------------

function firestoreBase(config) {
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/databases/(default)/documents`;
}

async function getDoc(config, adminToken, collection, id) {
  const res = await fetch(
    `${firestoreBase(config)}/${collection}/${encodeURIComponent(id)}`,
    { headers: { Authorization: `Bearer ${adminToken}` } }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("firestore-get-failed");
  const doc = await res.json();
  return { data: fromFirestoreFields(doc.fields), updateTime: doc.updateTime || "" };
}

async function createDoc(config, adminToken, collection, id, data) {
  const res = await fetch(
    `${firestoreBase(config)}/${collection}?documentId=${encodeURIComponent(id)}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ fields: toFirestoreFields(data) }),
    }
  );
  if (!res.ok) throw new Error("firestore-create-failed");
  return res.json().catch(() => null);
}

// Atualiza só os campos passados. Com preconditionUpdateTime, só grava
// se ninguém alterou o documento desde a leitura (evita baixa dobrada
// em webhook duplicado). Retorna false em conflito.
async function patchDoc(config, adminToken, collection, id, data, preconditionUpdateTime) {
  const params = new URLSearchParams();
  for (const field of Object.keys(data)) params.append("updateMask.fieldPaths", field);
  if (preconditionUpdateTime) params.set("currentDocument.updateTime", preconditionUpdateTime);
  const res = await fetch(
    `${firestoreBase(config)}/${collection}/${encodeURIComponent(id)}?${params.toString()}`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ fields: toFirestoreFields(data) }),
    }
  );
  if (res.status === 409 || res.status === 412) return false;
  if (!res.ok) throw new Error("firestore-patch-failed");
  return true;
}

// Clientes de um revendedor (para sincronizar o status do painel).
async function listarClientesDoRevendedor(config, adminToken, revendedorId) {
  const todos = [];
  for (let offset = 0; ; offset += 500) {
    const res = await fetch(`${firestoreBase(config)}:runQuery`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ structuredQuery: {
        from: [{ collectionId: "streaming_clientes" }],
        where: { fieldFilter: {
          field: { fieldPath: "revendedorId" }, op: "EQUAL",
          value: { stringValue: revendedorId },
        } },
        orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }],
        offset,
        limit: 500,
      } }),
    });
    if (!res.ok) throw new Error("firestore-query-failed");
    const linhas = await res.json();
    const docs = (Array.isArray(linhas) ? linhas : [])
      .filter((l) => l && l.document)
      .map((l) => ({
        id: (l.document.name || "").split("/").pop(),
        data: fromFirestoreFields(l.document.fields),
      }));
    todos.push(...docs);
    if (docs.length < 500) break;
  }
  return todos;
}

// Depois de renovar o painel, atualiza a cópia do status em todos os
// clientes do revendedor — é dela que o app corta/reativa. Melhor
// esforço: se falhar, o painel sincroniza na próxima abertura dele.
async function sincronizarClientes(config, adminToken, revendedorId, revendedor) {
  const semVencimento = revendedor.planoTipo === "sem_vencimento";
  const status = {
    painelPlanoTipo: semVencimento ? "sem_vencimento" : "mensalidade",
    painelVencimentoMillis: semVencimento ? 0 : Number(revendedor.vencimentoMillis) || 0,
    painelAtivo: revendedor.ativo === true,
  };
  const clientes = await listarClientesDoRevendedor(config, adminToken, revendedorId);
  const agora = Date.now();
  for (const cliente of clientes) {
    const d = cliente.data;
    if (d.painelPlanoTipo === status.painelPlanoTipo &&
        (Number(d.painelVencimentoMillis) || 0) === status.painelVencimentoMillis &&
        d.painelAtivo === status.painelAtivo) continue;
    await patchDoc(config, adminToken, "streaming_clientes", cliente.id,
      { ...status, updatedAtMillis: agora });
  }
}

// ---------------------------------------------------------------------------
// Mercado Pago
// ---------------------------------------------------------------------------

async function mpGetPayment(config, paymentId) {
  const res = await fetch(
    `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
    { headers: { Authorization: `Bearer ${config.mpAccessToken}` } }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("mp-get-failed");
  return res.json();
}

// ---------------------------------------------------------------------------
// Baixa de um pagamento confirmado (webhook e /status).
// Nunca confia no corpo da notificação: relê o pagamento no MP e
// confere referência, valor e id contra o registro nosso. A reserva
// com pré-condição garante renovação/crédito exatamente uma vez.
// ---------------------------------------------------------------------------

async function processMpPayment(config, adminToken, mpPayment) {
  const now = Date.now();
  const ref = parseExternalReference(mpPayment && mpPayment.external_reference);
  if (!ref) return { outcome: "ignorado" };

  const pagamentoDoc = await getDoc(config, adminToken, "streaming_pagamentos", ref.pagamentoId);
  if (!pagamentoDoc) return { outcome: "ignorado" };
  const pagamento = pagamentoDoc.data;

  const amount = roundMoney(mpPayment.transaction_amount);
  const expected = roundMoney(pagamento.valor);
  const matches =
    pagamento.revendedorId === ref.revendedorId &&
    pagamento.tipo === ref.tipo &&
    Number.isFinite(amount) &&
    Math.abs(amount - expected) <= 0.01 &&
    (!pagamento.mpPaymentId || String(pagamento.mpPaymentId) === String(mpPayment.id));
  if (!matches) return { outcome: "divergente" };
  if (pagamento.status === "aprovado") return { outcome: "ja-aprovado" };
  if (pagamento.status !== "pendente") return { outcome: "ignorado" };

  const mpStatus = String(mpPayment.status || "").toLowerCase();
  if (mpStatus === "rejected" || mpStatus === "cancelled") {
    await patchDoc(config, adminToken, "streaming_pagamentos", ref.pagamentoId, {
      status: mpStatus === "rejected" ? "recusado" : "cancelado",
      mpPaymentId: String(mpPayment.id),
      updatedAtMillis: now,
    }, pagamentoDoc.updateTime);
    return { outcome: mpStatus === "rejected" ? "recusado" : "cancelado" };
  }
  if (mpStatus !== "approved") return { outcome: "pendente" };

  const dias = Number(pagamento.dias) || 0;
  const quantidade = Number(pagamento.quantidade) || 0;
  if (ref.tipo === "mensalidade" && (!Number.isInteger(dias) || dias < 1 || dias > 366))
    return { outcome: "divergente" };
  if (ref.tipo === "creditos" && (!Number.isInteger(quantidade) || quantidade < 1 || quantidade > 1000))
    return { outcome: "divergente" };

  const claimed = await patchDoc(config, adminToken, "streaming_pagamentos", ref.pagamentoId, {
    status: "aprovado",
    mpPaymentId: String(mpPayment.id),
    aprovadoEmMillis: now,
    updatedAtMillis: now,
  }, pagamentoDoc.updateTime);
  if (!claimed) {
    const again = await getDoc(config, adminToken, "streaming_pagamentos", ref.pagamentoId);
    if (again && again.data.status === "aprovado") return { outcome: "ja-aprovado" };
    throw new Error("pagamento-claim-conflict");
  }

  try {
    let aplicado = null;
    for (let attempt = 0; attempt < 3 && !aplicado; attempt++) {
      const revDoc = await getDoc(config, adminToken, "streaming_revendedores", ref.revendedorId);
      if (!revDoc) throw new Error("revendedor-not-found");
      const rev = revDoc.data;
      let patch;
      if (ref.tipo === "mensalidade") {
        patch = {
          vencimentoMillis: computeNewExpiration(now, rev.vencimentoMillis, dias),
        };
      } else {
        patch = { creditos: (Number(rev.creditos) || 0) + quantidade };
      }
      const ok = await patchDoc(config, adminToken, "streaming_revendedores",
        ref.revendedorId, patch, revDoc.updateTime);
      if (ok) aplicado = { ...rev, ...patch };
    }
    if (!aplicado) throw new Error("aplicacao-conflito");

    // Reativa os clientes no app (melhor esforço; o painel também
    // sincroniza quando o revendedor abre).
    try {
      await sincronizarClientes(config, adminToken, ref.revendedorId, aplicado);
    } catch (err) {
      console.error("sync-clientes-failed", String(err && err.message || err));
    }
    return { outcome: "aprovado" };
  } catch (err) {
    // Volta para pendente (melhor esforço) para o próximo
    // webhook/status tentar de novo, em vez de aprovado sem aplicar.
    try {
      await patchDoc(config, adminToken, "streaming_pagamentos", ref.pagamentoId, {
        status: "pendente",
        aprovadoEmMillis: 0,
        updatedAtMillis: Date.now(),
      });
    } catch (_) { /* fica aprovado; ajuste manual no painel ADM */ }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

async function handleCriarPagamento(config, request, url) {
  const user = await verifyUserToken(config, request);
  if (!user) return errorResponse("Sua sessão expirou. Saia e entre de novo no painel.", 401);

  let body;
  try { body = await request.json(); }
  catch (_) { return errorResponse("Pedido inválido. Tente novamente.", 400); }
  const tipo = body && typeof body.tipo === "string" ? body.tipo : "";
  if (tipo !== "mensalidade" && tipo !== "creditos")
    return errorResponse("Tipo de pagamento inválido. Atualize a página e tente de novo.", 400);
  if (!user.email)
    return errorResponse("Sua conta não tem e-mail cadastrado, e o Pix precisa de um e-mail. Fale com o administrador.", 400);

  const adminToken = await getAdminToken(config);
  const [configDoc, revDoc] = await Promise.all([
    getDoc(config, adminToken, "streaming_config", "sistema"),
    getDoc(config, adminToken, "streaming_revendedores", user.uid),
  ]);
  if (!revDoc)
    return errorResponse("Conta de revendedor não encontrada. Fale com o administrador.", 404);
  if (!planoCompativel(revDoc.data, tipo)) {
    return errorResponse(revDoc.data.ativo !== true
      ? "Seu painel ainda não foi ativado pelo administrador."
      : tipo === "creditos"
        ? "Compra de créditos é para o plano sem vencimento. Seu plano é mensalidade: use o botão Renovar."
        : "Renovação é para o plano mensalidade. Seu plano é sem vencimento: use Comprar crédito.", 400);
  }

  const cobranca = calcularCobranca(configDoc && configDoc.data, tipo, body.quantidade);
  if (cobranca.erro) return errorResponse(cobranca.erro, 400);

  const now = Date.now();
  const expiraEmMillis = now + PIX_EXPIRATION_MS;
  const pagamentoId = crypto.randomUUID();
  const externalReference = `${user.uid}|${tipo}|${pagamentoId}`;

  await createDoc(config, adminToken, "streaming_pagamentos", pagamentoId, {
    revendedorId: user.uid,
    tipo,
    quantidade: cobranca.quantidade,
    dias: cobranca.dias,
    valor: cobranca.valor,
    valorUnitario: cobranca.valorUnitario,
    status: "pendente",
    mpPaymentId: "",
    externalReference,
    createdAtMillis: now,
    updatedAtMillis: now,
    aprovadoEmMillis: 0,
  });

  let mpPayment = null;
  try {
    const notificationUrl =
      `${url.origin}/webhook` +
      (config.webhookSecret ? `?secret=${encodeURIComponent(config.webhookSecret)}` : "");
    const res = await fetch("https://api.mercadopago.com/v1/payments", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.mpAccessToken}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": pagamentoId,
      },
      body: JSON.stringify({
        transaction_amount: cobranca.valor,
        description: tipo === "mensalidade"
          ? `Max Streaming - Mensalidade do painel (${cobranca.dias} dias)`
          : `Max Streaming - ${cobranca.quantidade} crédito(s)`,
        payment_method_id: "pix",
        payer: { email: user.email },
        external_reference: externalReference,
        notification_url: notificationUrl,
        date_of_expiration: formatMpExpiration(new Date(expiraEmMillis)),
      }),
    });
    if (res.ok) mpPayment = await res.json();
    else {
      const detail = await res.text().catch(() => "");
      console.error("mp-create-failed", res.status, detail.slice(0, 500));
    }
  } catch (err) {
    console.error("mp-create-error", String(err && err.message || err));
    mpPayment = null;
  }

  const transactionData =
    mpPayment && mpPayment.point_of_interaction &&
    mpPayment.point_of_interaction.transaction_data;
  const qrCode = transactionData && transactionData.qr_code;
  const qrCodeBase64 = transactionData && transactionData.qr_code_base64;
  if (!mpPayment || !mpPayment.id || !qrCode) {
    try {
      await patchDoc(config, adminToken, "streaming_pagamentos", pagamentoId, {
        status: "cancelado",
        updatedAtMillis: Date.now(),
      });
    } catch (_) { /* melhor esforço */ }
    return errorResponse(
      "Não foi possível gerar o Pix agora. Confira sua conexão e tente novamente em alguns minutos.",
      502
    );
  }

  try {
    await patchDoc(config, adminToken, "streaming_pagamentos", pagamentoId, {
      mpPaymentId: String(mpPayment.id),
      updatedAtMillis: Date.now(),
    });
  } catch (_) { /* webhook encontra pelo external_reference */ }

  return jsonResponse({
    ok: true,
    pagamentoId,
    qrCode,
    qrCodeBase64: qrCodeBase64 || "",
    valor: cobranca.valor,
    valorUnitario: cobranca.valorUnitario,
    tipo,
    dias: cobranca.dias,
    quantidade: cobranca.quantidade,
    expiraEmMillis,
  });
}

async function handleWebhook(config, request, url) {
  if (config.webhookSecret && url.searchParams.get("secret") !== config.webhookSecret)
    return errorResponse("Notificação não autorizada.", 403);

  let body = null;
  try { body = await request.json(); } catch (_) { body = null; }
  const type = (body && (body.type || body.topic)) ||
    url.searchParams.get("type") || url.searchParams.get("topic") || "";
  const paymentId = (body && body.data && body.data.id) || (body && body.id) ||
    url.searchParams.get("data.id") || url.searchParams.get("id") || "";

  if (type && String(type).toLowerCase() !== "payment")
    return jsonResponse({ ok: true, ignorado: true });
  if (!paymentId || !/^[A-Za-z0-9_-]{1,64}$/.test(String(paymentId)))
    return errorResponse("Notificação inválida.", 400);

  const mpPayment = await mpGetPayment(config, String(paymentId));
  if (!mpPayment) return jsonResponse({ ok: true, ignorado: true });

  const adminToken = await getAdminToken(config);
  const result = await processMpPayment(config, adminToken, mpPayment);
  return jsonResponse({ ok: true, resultado: result.outcome });
}

async function handleStatus(config, request, url) {
  const user = await verifyUserToken(config, request);
  if (!user) return errorResponse("Sua sessão expirou. Saia e entre de novo no painel.", 401);
  const pagamentoId = url.searchParams.get("pagamentoId") || "";
  if (!ID_PATTERN.test(pagamentoId)) return errorResponse("Pagamento inválido.", 400);

  const adminToken = await getAdminToken(config);
  let pagamentoDoc = await getDoc(config, adminToken, "streaming_pagamentos", pagamentoId);
  if (!pagamentoDoc || pagamentoDoc.data.revendedorId !== user.uid)
    return errorResponse("Pagamento não encontrado.", 404);

  if (pagamentoDoc.data.status === "pendente" && pagamentoDoc.data.mpPaymentId) {
    try {
      const mpPayment = await mpGetPayment(config, String(pagamentoDoc.data.mpPaymentId));
      if (mpPayment) {
        await processMpPayment(config, adminToken, mpPayment);
        const refreshed = await getDoc(config, adminToken, "streaming_pagamentos", pagamentoId);
        if (refreshed) pagamentoDoc = refreshed;
      }
    } catch (_) { /* devolve o status atual; o painel tenta de novo */ }
  }

  const p = pagamentoDoc.data;
  const createdAtMillis = Number(p.createdAtMillis) || 0;
  return jsonResponse({
    ok: true,
    pagamentoId,
    status: p.status || "pendente",
    tipo: p.tipo || "",
    valor: roundMoney(p.valor),
    dias: Number(p.dias) || 0,
    quantidade: Number(p.quantidade) || 0,
    createdAtMillis,
    expiraEmMillis: createdAtMillis ? createdAtMillis + PIX_EXPIRATION_MS : 0,
    aprovadoEmMillis: Number(p.aprovadoEmMillis) || 0,
  });
}

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  if (request.method === "OPTIONS")
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (url.pathname === "/health") {
    if (request.method !== "GET") return errorResponse("Método não permitido.", 405);
    return jsonResponse({ ok: true });
  }
  const config = getConfig(env);
  if (!config.complete)
    return errorResponse("O servidor de pagamentos ainda não foi configurado. Fale com o administrador.", 500);
  try {
    if (url.pathname === "/criar-pagamento") {
      if (request.method !== "POST") return errorResponse("Método não permitido.", 405);
      return await handleCriarPagamento(config, request, url);
    }
    if (url.pathname === "/webhook") {
      if (request.method !== "POST") return errorResponse("Método não permitido.", 405);
      return await handleWebhook(config, request, url);
    }
    if (url.pathname === "/status") {
      if (request.method !== "GET") return errorResponse("Método não permitido.", 405);
      return await handleStatus(config, request, url);
    }
    return errorResponse("Endereço não encontrado.", 404);
  } catch (_) {
    return errorResponse(
      "Algo deu errado no servidor de pagamentos. Tente novamente em alguns minutos.", 500);
  }
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
