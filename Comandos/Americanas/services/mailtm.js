"use strict";

const https = require("https");
const zlib = require("zlib");
const { randomAlphanumeric } = require("../utils/generators");

const BASE_URL = process.env.MAILTM_BASE_URL || "https://api.mail.tm";
const URL_DOMAINS = `${BASE_URL}/domains`;
const URL_ACCOUNTS = `${BASE_URL}/accounts`;
const URL_TOKEN = `${BASE_URL}/token`;
const URL_MESSAGES = `${BASE_URL}/messages`;
const MAILDROP_GQL_URL = "https://api.maildrop.cc/graphql";
const GUERRILLA_API_URL = "https://api.guerrillamail.com/ajax.php";
const DEFAULT_MAIL_PASSWORD = process.env.AMERICANAS_DEFAULT_MAIL_PASSWORD || "AmericanasMail123!";
const REQUEST_TIMEOUT_MS = 12000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function httpJsonRequest(url, options = {}, payload = null) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const bodyBuf = payload
      ? Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload))
      : null;

    const headers = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Accept: "application/json",
      "Accept-Encoding": "gzip, deflate, br",
      ...(options.headers || {})
    };

    if (bodyBuf) {
      headers["Content-Length"] = String(bodyBuf.length);
      if (!headers["Content-Type"] && !headers["content-type"]) {
        headers["Content-Type"] = "application/json";
      }
    }

    const req = https.request(
      {
        hostname: parsed.hostname,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method || (bodyBuf ? "POST" : "GET"),
        headers,
        timeout: options.timeout || REQUEST_TIMEOUT_MS
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const enc = res.headers["content-encoding"];

          const finish = (decompressed) => {
            const rawText = decompressed.toString("utf8");
            let data = null;
            try {
              data = JSON.parse(rawText);
            } catch {
              data = rawText;
            }

            resolve({
              status: res.statusCode || 0,
              ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
              headers: res.headers || {},
              data,
              raw: rawText
            });
          };

          if (enc === "gzip") {
            zlib.gunzip(buf, (err, dec) => (err ? finish(buf) : finish(dec)));
          } else if (enc === "br") {
            zlib.brotliDecompress(buf, (err, dec) => (err ? finish(buf) : finish(dec)));
          } else {
            finish(buf);
          }
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Timeout após ${options.timeout || REQUEST_TIMEOUT_MS}ms em ${url}`));
    });
    req.on("error", reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

// ─── Provider 1: Mail.tm ──────────────────────────────────────────────────────

async function obterDominioDisponivel() {
  const res = await httpJsonRequest(URL_DOMAINS);
  if (!res.ok) {
    throw new Error(`Falha ao obter domínios do Mail.tm (HTTP ${res.status}): ${res.raw}`);
  }

  const list = res.data?.["hydra:member"] || res.data || [];
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error("Nenhum domínio disponível retornado pelo Mail.tm.");
  }

  const activeDomains = list.filter((d) => d.isActive !== false);
  const selected = (activeDomains.length > 0 ? activeDomains[0] : list[0])?.domain;
  if (!selected) {
    throw new Error("Domínio inválido retornado pelo Mail.tm.");
  }

  return selected;
}

async function criarContaMailTm({ email, senha, maxRetries = 4, delayBaseMs = 2500 }) {
  for (let tentativa = 1; tentativa <= maxRetries; tentativa++) {
    const res = await httpJsonRequest(
      URL_ACCOUNTS,
      { method: "POST" },
      { address: email, password: senha }
    );

    if (res.ok) {
      return res.data;
    }

    if (res.status === 429) {
      const wait = delayBaseMs * tentativa;
      await sleep(wait);
      continue;
    }

    throw new Error(`Erro ao criar conta no Mail.tm (${res.status}): ${res.raw}`);
  }

  throw new Error(`Limite de taxa atingido no Mail.tm após ${maxRetries} tentativas.`);
}

async function autenticarMailTm({ email, senha, maxRetries = 3 }) {
  for (let tentativa = 1; tentativa <= maxRetries; tentativa++) {
    const res = await httpJsonRequest(
      URL_TOKEN,
      { method: "POST" },
      { address: email, password: senha }
    );

    if (res.ok && res.data?.token) {
      return res.data.token;
    }

    if (res.status === 429) {
      await sleep(2000 * tentativa);
      continue;
    }

    throw new Error(`Falha ao autenticar no Mail.tm (${res.status}): ${res.raw}`);
  }

  throw new Error("Não foi possível autenticar no Mail.tm.");
}

async function listarMensagens({ token }) {
  const res = await httpJsonRequest(URL_MESSAGES, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` }
  });

  if (!res.ok) {
    throw new Error(`Falha ao listar mensagens do Mail.tm (${res.status})`);
  }

  const list = res.data?.["hydra:member"] || res.data?.messages || res.data || [];
  return Array.isArray(list) ? list : [];
}

async function obterDetalheMensagem({ token, id }) {
  const res = await httpJsonRequest(`${URL_MESSAGES}/${id}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` }
  });

  if (!res.ok) {
    throw new Error(`Falha ao obter detalhe da mensagem (${res.status})`);
  }

  return res.data;
}

// ─── Provider 2: Maildrop.cc (fallback) ───────────────────────────────────────

async function maildropQuery(query, variables = {}) {
  const res = await httpJsonRequest(
    MAILDROP_GQL_URL,
    { method: "POST" },
    { query, variables }
  );
  if (!res.ok || res.data?.errors) {
    throw new Error(
      `Falha na API Maildrop.cc (HTTP ${res.status}): ${JSON.stringify(res.data?.errors || res.raw)}`
    );
  }
  return res.data?.data;
}

async function criarEmailMaildrop({ senha = null, prefixo = "ame" } = {}) {
  const mailbox = `${prefixo}${randomAlphanumeric(9)}`.toLowerCase();
  // Valida que a API do Maildrop está respondendo
  const data = await maildropQuery(
    `query Inbox($mailbox: String!) { inbox(mailbox: $mailbox) { id } }`,
    { mailbox }
  );
  if (!Array.isArray(data?.inbox)) {
    throw new Error("Resposta inesperada do Maildrop.cc.");
  }
  return {
    email: `${mailbox}@maildrop.cc`,
    senhaMailbox: senha || DEFAULT_MAIL_PASSWORD,
    domain: "maildrop.cc",
    token: `maildrop:${mailbox}`,
    provider: "maildrop"
  };
}

async function buscarCodigoMaildrop(mailbox) {
  const data = await maildropQuery(
    `query Inbox($mailbox: String!) { inbox(mailbox: $mailbox) { id headerfrom subject date } }`,
    { mailbox }
  );
  const mensagens = Array.isArray(data?.inbox) ? data.inbox : [];
  for (const msg of mensagens) {
    const codigoSubject = extrairCodigoAcesso(msg.subject);
    if (codigoSubject) return { codigo: codigoSubject, message: msg };

    if (msg.id) {
      const detData = await maildropQuery(
        `query Msg($mailbox: String!, $id: String!) { message(mailbox: $mailbox, id: $id) { id subject data html } }`,
        { mailbox, id: msg.id }
      );
      const detalhe = detData?.message;
      if (detalhe) {
        const fullContent = `${detalhe.subject || ""} ${detalhe.data || ""} ${detalhe.html || ""}`;
        const codigo = extrairCodigoAcesso(fullContent);
        if (codigo) return { codigo, message: detalhe };
      }
    }
  }
  return null;
}

// ─── Provider 3: GuerrillaMail (fallback) ─────────────────────────────────────

async function criarEmailGuerrilla({ senha = null } = {}) {
  const res = await httpJsonRequest(`${GUERRILLA_API_URL}?f=get_email_address&lang=en`);
  if (!res.ok || !res.data?.email_addr || !res.data?.sid_token) {
    throw new Error(`Falha ao criar e-mail no GuerrillaMail (HTTP ${res.status}): ${res.raw}`);
  }
  const email = res.data.email_addr;
  const domain = email.split("@")[1] || "guerrillamailblock.com";
  return {
    email,
    senhaMailbox: senha || DEFAULT_MAIL_PASSWORD,
    domain,
    token: `guerrillamail:${res.data.sid_token}`,
    provider: "guerrillamail"
  };
}

async function buscarCodigoGuerrilla(sidToken) {
  const res = await httpJsonRequest(
    `${GUERRILLA_API_URL}?f=check_email&seq=0&sid_token=${encodeURIComponent(sidToken)}`
  );
  if (!res.ok) return null;

  const list = Array.isArray(res.data?.list) ? res.data.list : [];
  for (const msg of list) {
    // Ignora o e-mail de boas-vindas padrão do GuerrillaMail
    if (
      String(msg.mail_from || "").toLowerCase().includes("guerrillamail.com") ||
      String(msg.mail_subject || "").toLowerCase().includes("welcome to guerrilla")
    ) {
      continue;
    }

    const codigoSubject = extrairCodigoAcesso(msg.mail_subject);
    if (codigoSubject) return { codigo: codigoSubject, message: msg };

    const codigoExcerpt = extrairCodigoAcesso(msg.mail_excerpt);
    if (codigoExcerpt) return { codigo: codigoExcerpt, message: msg };

    if (msg.mail_id) {
      const detRes = await httpJsonRequest(
        `${GUERRILLA_API_URL}?f=fetch_email&email_id=${encodeURIComponent(msg.mail_id)}&sid_token=${encodeURIComponent(sidToken)}`
      );
      if (detRes.ok && detRes.data) {
        const fullContent = `${detRes.data.mail_subject || ""} ${detRes.data.mail_body || ""}`;
        const codigo = extrairCodigoAcesso(fullContent);
        if (codigo) return { codigo, message: detRes.data };
      }
    }
  }
  return null;
}

// ─── Funções unificadas ───────────────────────────────────────────────────────

function extrairCodigoAcesso(texto) {
  if (!texto || typeof texto !== "string") return null;
  const match = texto.match(/\b(\d{6})\b/);
  return match ? match[1] : null;
}

async function aguardarCodigoAmericanas({
  email,
  senha,
  token = null,
  timeoutMs = 90000,
  intervaloMs = 2500,
  onTick = null
}) {
  let provider = "mailtm";
  let providerKey = token;

  if (typeof token === "string" && token.startsWith("maildrop:")) {
    provider = "maildrop";
    providerKey = token.slice("maildrop:".length);
  } else if (typeof token === "string" && token.startsWith("guerrillamail:")) {
    provider = "guerrillamail";
    providerKey = token.slice("guerrillamail:".length);
  } else if (!token && typeof email === "string" && email.endsWith("@maildrop.cc")) {
    provider = "maildrop";
    providerKey = email.split("@")[0];
  } else {
    providerKey = token || (await autenticarMailTm({ email, senha }));
  }

  const startTime = Date.now();
  let tentativa = 0;

  while (Date.now() - startTime < timeoutMs) {
    tentativa += 1;
    if (typeof onTick === "function") {
      onTick({ tentativa, elapsedMs: Date.now() - startTime });
    }

    try {
      if (provider === "maildrop") {
        const found = await buscarCodigoMaildrop(providerKey);
        if (found) return found;
      } else if (provider === "guerrillamail") {
        const found = await buscarCodigoGuerrilla(providerKey);
        if (found) return found;
      } else {
        const mensagens = await listarMensagens({ token: providerKey });

        for (const msg of mensagens) {
          const codigoSubject = extrairCodigoAcesso(msg.subject);
          if (codigoSubject) return { codigo: codigoSubject, message: msg };

          const codigoIntro = extrairCodigoAcesso(msg.intro);
          if (codigoIntro) return { codigo: codigoIntro, message: msg };

          if (msg.id) {
            const detalhe = await obterDetalheMensagem({ token: providerKey, id: msg.id });
            const text = detalhe.text || "";
            const html = Array.isArray(detalhe.html)
              ? detalhe.html.join(" ")
              : detalhe.html || "";
            const fullContent = `${detalhe.subject || ""} ${text} ${html}`;
            const codigo = extrairCodigoAcesso(fullContent);
            if (codigo) {
              return { codigo, message: detalhe };
            }
          }
        }
      }
    } catch {
      // Ignora erro momentâneo de requisição
    }

    await sleep(intervaloMs);
  }

  throw new Error(`Código de verificação da Americanas não chegou em ${timeoutMs / 1000}s.`);
}

async function criarEmailMailTm({ senha = null, prefixo = "ame" } = {}) {
  const domain = await obterDominioDisponivel();
  const randUser = `${prefixo}${randomAlphanumeric(9)}`;
  const email = `${randUser}@${domain}`;
  const senhaMailbox = senha || DEFAULT_MAIL_PASSWORD;

  await criarContaMailTm({ email, senha: senhaMailbox });
  const token = await autenticarMailTm({ email, senha: senhaMailbox });

  return {
    email,
    senhaMailbox,
    domain,
    token,
    provider: "mailtm"
  };
}

async function criarEmailTemporario({ senha = null, prefixo = "ame" } = {}) {
  const erros = [];

  // 1. Tenta Mail.tm (provedor principal)
  try {
    return await criarEmailMailTm({ senha, prefixo });
  } catch (err) {
    erros.push(`Mail.tm: ${err.message}`);
    console.warn(`[TempMail] Mail.tm indisponível (${err.message}), tentando Maildrop.cc...`);
  }

  // 2. Fallback: Maildrop.cc
  try {
    return await criarEmailMaildrop({ senha, prefixo });
  } catch (err) {
    erros.push(`Maildrop.cc: ${err.message}`);
    console.warn(`[TempMail] Maildrop.cc indisponível (${err.message}), tentando GuerrillaMail...`);
  }

  // 3. Fallback: GuerrillaMail
  try {
    return await criarEmailGuerrilla({ senha });
  } catch (err) {
    erros.push(`GuerrillaMail: ${err.message}`);
  }

  throw new Error(`Nenhum provedor de e-mail temporário disponível. (${erros.join(" | ")})`);
}

module.exports = {
  DEFAULT_MAIL_PASSWORD,
  obterDominioDisponivel,
  criarContaMailTm,
  autenticarMailTm,
  listarMensagens,
  obterDetalheMensagem,
  extrairCodigoAcesso,
  aguardarCodigoAmericanas,
  criarEmailTemporario
};
