const fs = require("fs");
const path = require("path");
const {
  proto,
  downloadMediaMessage,
  getBinaryNodeChild,
  getBinaryNodeChildren,
} = require("@whiskeysockets/baileys");

const MONITORES_FILE = path.join(process.cwd(), "cupons-shopee-monitores.json");
const CONFIG_FILE = path.join(process.cwd(), "comandos-config.json");

const CANAL_NOME_PADRAO = "Fada dos Cupons";
const INTERVALO_POLLING_MS = 8 * 1000; // 8 segundos (busca ativa de novas postagens no canal)
const MAX_IDADE_MSG_MS = 5 * 60 * 1000; // ignora mensagens com mais de 5 min
const TIMEOUT_DOWNLOAD_IMAGEM_MS = 4 * 1000; // não atrasa o alerta se a mídia demorar
const MAX_IDS_PROCESSADOS = 500;

function normalizarTexto(texto = "") {
  return String(texto)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();
}

function ehCupomShopee(texto = "") {
  if (!texto) return false;
  const norm = normalizarTexto(texto);
  return norm.includes("CUPOM SHOPEE") || norm.includes("CUPONS SHOPEE");
}

function extrairCodigoConviteCanal(entrada = "") {
  const texto = String(entrada || "").trim();
  if (!texto) return null;

  // JID direto: 120363...@newsletter
  if (/^\d+@newsletter$/i.test(texto)) {
    return { tipo: "jid", valor: texto.toLowerCase() };
  }

  // Link de canal do WhatsApp: https://whatsapp.com/channel/0029Va...
  const matchLink = texto.match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/i);
  if (matchLink && matchLink[1]) {
    return { tipo: "invite", valor: matchLink[1] };
  }

  // Código de convite puro (sem espaços nem barras)
  if (/^[A-Za-z0-9_-]{10,}$/.test(texto)) {
    return { tipo: "invite", valor: texto };
  }

  return null;
}

function desembrulharMensagem(rawMessage) {
  if (!rawMessage || typeof rawMessage !== "object") return null;
  return (
    rawMessage.ephemeralMessage?.message ||
    rawMessage.viewOnceMessage?.message ||
    rawMessage.viewOnceMessageV2?.message ||
    rawMessage.deviceSentMessage?.message ||
    rawMessage.editedMessage?.message?.protocolMessage?.editedMessage ||
    rawMessage.documentWithCaptionMessage?.message ||
    rawMessage
  );
}

function extrairTextoMensagem(rawMessage) {
  const inner = desembrulharMensagem(rawMessage);
  if (!inner) return "";

  return (
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.imageMessage?.caption ||
    inner.videoMessage?.caption ||
    inner.documentMessage?.caption ||
    inner.listResponseMessage?.title ||
    ""
  ).trim();
}

function temImagem(rawMessage) {
  const inner = desembrulharMensagem(rawMessage);
  return Boolean(inner?.imageMessage);
}

function lerConfigCanal() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
      const cfg = parsed["cupons-shopee"] || {};
      return {
        canalNome: cfg.canalNome || CANAL_NOME_PADRAO,
        canalJid: cfg.canalJid || null,
      };
    }
  } catch (err) {
    console.warn("[MONITOR CUPONS SHOPEE] Aviso ao ler comandos-config.json:", err.message);
  }
  return {
    canalNome: CANAL_NOME_PADRAO,
    canalJid: null,
  };
}

function salvarConfigCanal({ canalJid, canalNome }) {
  try {
    let parsed = {};
    if (fs.existsSync(CONFIG_FILE)) {
      parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    }
    if (!parsed["cupons-shopee"]) {
      parsed["cupons-shopee"] = { ativo: true, autorizados: ["*"] };
    }
    if (canalJid) parsed["cupons-shopee"].canalJid = canalJid;
    if (canalNome) parsed["cupons-shopee"].canalNome = canalNome;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(parsed, null, 2), "utf8");
  } catch (err) {
    console.error("[MONITOR CUPONS SHOPEE] Erro ao salvar canal no comandos-config.json:", err.message);
  }
}

class MonitorCuponsShopee {
  constructor() {
    this.monitores = new Map(); // chatId -> { ativadoEm, ultimaNotificacaoEm }
    this.mensagensEnviadas = new Set(); // dedup de messageId / fingerprint
    this.metadataCache = new Map(); // jid -> { nome, consultadoEm }
    this.getSock = null;
    this.sendTextWithLog = null;
    this.sendImageWithLog = null;
    this.pollingIntervalId = null;
    this.liveUpdatesTimeoutId = null;
    this.emExecucaoPolling = false;

    const cfg = lerConfigCanal();
    this.canalNome = cfg.canalNome;
    this.canalJid = cfg.canalJid;

    this.carregarMonitores();
  }

  carregarMonitores() {
    try {
      if (fs.existsSync(MONITORES_FILE)) {
        const raw = fs.readFileSync(MONITORES_FILE, "utf8");
        const parsed = JSON.parse(raw);

        // Suporta formato { canalJid, canalNome, assinantes: [...] } ou array simples
        const lista = Array.isArray(parsed) ? parsed : parsed.assinantes || [];
        if (!Array.isArray(parsed)) {
          if (parsed.canalJid && !this.canalJid) this.canalJid = parsed.canalJid;
          if (parsed.canalNome && !this.canalNome) this.canalNome = parsed.canalNome;
          if (Array.isArray(parsed.mensagensEnviadas)) {
            for (const id of parsed.mensagensEnviadas.slice(-MAX_IDS_PROCESSADOS)) {
              this.mensagensEnviadas.add(id);
            }
          }
        }

        for (const item of lista) {
          if (item.chatId) {
            this.monitores.set(item.chatId, {
              ativadoEm: item.ativadoEm || new Date().toISOString(),
              ultimaNotificacaoEm: item.ultimaNotificacaoEm || 0,
            });
          }
        }

        if (this.monitores.size > 0) {
          console.log(
            `[MONITOR CUPONS SHOPEE] ${this.monitores.size} monitor(es) ativo(s) recuperado(s) do disco.`
          );
        }
      }
    } catch (err) {
      console.error("[MONITOR CUPONS SHOPEE] Erro ao carregar monitores salvos:", err.message);
    }
  }

  salvarMonitores() {
    try {
      const assinantes = [];
      for (const [chatId, dados] of this.monitores.entries()) {
        assinantes.push({
          chatId,
          ativadoEm: dados.ativadoEm,
          ultimaNotificacaoEm: dados.ultimaNotificacaoEm,
        });
      }
      const payload = {
        canalNome: this.canalNome,
        canalJid: this.canalJid,
        assinantes,
        mensagensEnviadas: Array.from(this.mensagensEnviadas).slice(-MAX_IDS_PROCESSADOS),
      };
      fs.writeFileSync(MONITORES_FILE, JSON.stringify(payload, null, 2), "utf8");
    } catch (err) {
      console.error("[MONITOR CUPONS SHOPEE] Erro ao salvar monitores:", err.message);
    }
  }

  registrarMensagemEnviada(chave) {
    if (!chave) return;
    this.mensagensEnviadas.add(chave);
    if (this.mensagensEnviadas.size > MAX_IDS_PROCESSADOS) {
      const maisAntigo = this.mensagensEnviadas.values().next().value;
      this.mensagensEnviadas.delete(maisAntigo);
    }
  }

  isMonitorando(chatId) {
    return this.monitores.has(chatId);
  }

  ativar(chatId) {
    this.monitores.set(chatId, {
      ativadoEm: new Date().toISOString(),
      ultimaNotificacaoEm: 0,
    });
    this.salvarMonitores();
    console.log(`[MONITOR CUPONS SHOPEE] Monitor ativado para ${chatId}`);
  }

  desativar(chatId) {
    const existia = this.monitores.delete(chatId);
    if (existia) {
      this.salvarMonitores();
      console.log(`[MONITOR CUPONS SHOPEE] Monitor desativado para ${chatId}`);
    }
    return existia;
  }

  alternar(chatId) {
    if (this.isMonitorando(chatId)) {
      this.desativar(chatId);
      return {
        ativo: false,
        mensagem:
          "🔴 *Monitoramento de Cupons Shopee DESATIVADO!*\n" +
          "Você não receberá mais notificações automáticas de cupons da Shopee.\n\n" +
          "_Envie /cupons-shopee a qualquer momento para reativar._",
      };
    }

    this.ativar(chatId);

    const linhas = [
      "🟢 *Monitoramento de Cupons Shopee ATIVADO!*",
      "",
      `📢 Canal: *${this.canalNome}*`,
      "🔎 Filtro: *🚨 CUPOM SHOPEE 🚨*",
      "🔔 Avisaremos assim que um novo cupom da Shopee aparecer no canal!",
    ];

    if (!this.canalJid) {
      linhas.push(
        "",
        "💡 _O canal será identificado automaticamente na próxima postagem. Se quiser vincular agora, envie: /cupons-shopee canal <link do canal>_"
      );
    }

    linhas.push(
      "",
      "_Para desativar a qualquer momento, basta enviar /cupons-shopee novamente._"
    );

    // Garante assinatura de live updates se já temos o JID do canal
    if (this.canalJid) {
      this.assinarLiveUpdates().catch(() => {});
    }

    return {
      ativo: true,
      mensagem: linhas.join("\n"),
    };
  }

  obterStatus(chatId) {
    const ativoNoChat = this.isMonitorando(chatId);
    return [
      "📊 *Status — Monitoramento Cupons Shopee*",
      "",
      `🔹 Neste chat: *${ativoNoChat ? "🟢 Ativado" : "🔴 Desativado"}*`,
      `📢 Canal monitorado: *${this.canalNome}*`,
      `🆔 ID do canal: ${this.canalJid ? `\`${this.canalJid}\`` : "_aguardando detecção automática_"}`,
      `👥 Total de chats monitorando: *${this.monitores.size}*`,
      "",
      "_Use /cupons-shopee para ativar/desativar ou /cupons-shopee canal <link> para vincular o canal._",
    ].join("\n");
  }

  async configurarCanal(sock, entrada) {
    const parsed = extrairCodigoConviteCanal(entrada);
    if (!parsed) {
      return {
        ok: false,
        mensagem:
          "❌ Link ou ID de canal inválido.\n" +
          "Exemplo: `/cupons-shopee canal https://whatsapp.com/channel/0029Va...`",
      };
    }

    if (!sock || typeof sock.newsletterMetadata !== "function") {
      return {
        ok: false,
        mensagem: "❌ Conexão com o WhatsApp não está pronta para consultar canais.",
      };
    }

    try {
      const meta = await sock.newsletterMetadata(parsed.tipo, parsed.valor);
      const jid = meta?.id || (parsed.tipo === "jid" ? parsed.valor : null);
      const nome =
        meta?.thread_metadata?.name?.text ||
        meta?.name ||
        this.canalNome ||
        CANAL_NOME_PADRAO;

      if (!jid) {
        return {
          ok: false,
          mensagem:
            "❌ Não foi possível encontrar esse canal. Verifique se o link está correto.",
        };
      }

      this.canalJid = jid;
      this.canalNome = nome;
      this.metadataCache.set(jid, { nome, consultadoEm: Date.now() });

      salvarConfigCanal({ canalJid: jid, canalNome: nome });
      this.salvarMonitores();
      await this.assinarLiveUpdates();

      console.log(`[MONITOR CUPONS SHOPEE] Canal configurado: ${nome} (${jid})`);

      return {
        ok: true,
        jid,
        nome,
        mensagem:
          `✅ *Canal vinculado com sucesso!*\n\n` +
          `📢 Nome: *${nome}*\n` +
          `🆔 ID: \`${jid}\`\n` +
          `🔎 Filtro ativo: *🚨 CUPOM SHOPEE 🚨*\n\n` +
          `Agora o bot monitora este canal em tempo real!`,
      };
    } catch (err) {
      console.error("[MONITOR CUPONS SHOPEE] Erro ao consultar canal:", err?.message || err);
      return {
        ok: false,
        mensagem: `❌ Erro ao consultar o canal: ${err?.message || "falha desconhecida"}`,
      };
    }
  }

  iniciar({ getSock, sendTextWithLog, sendImageWithLog }) {
    this.getSock = getSock;
    this.sendTextWithLog = sendTextWithLog;
    this.sendImageWithLog = sendImageWithLog;

    if (this.canalJid) {
      this.assinarLiveUpdates().catch(() => {});
    }

    if (!this.pollingIntervalId) {
      this.pollingIntervalId = setInterval(
        () => this.executarRodadaPolling(),
        INTERVALO_POLLING_MS
      );
      this.pollingIntervalId.unref?.();
      console.log(
        `[MONITOR CUPONS SHOPEE] Serviço iniciado (canal: "${this.canalNome}"${this.canalJid ? ` | ${this.canalJid}` : " | detecção automática"}).`
      );
    }
  }

  async assinarLiveUpdates() {
    if (!this.canalJid) return;
    const sock = typeof this.getSock === "function" ? this.getSock() : null;
    if (!sock?.ws?.isOpen || typeof sock.subscribeNewsletterUpdates !== "function") {
      return;
    }

    if (this.liveUpdatesTimeoutId) {
      clearTimeout(this.liveUpdatesTimeoutId);
      this.liveUpdatesTimeoutId = null;
    }

    try {
      const res = await sock.subscribeNewsletterUpdates(this.canalJid);
      const durationSec = Number(res?.duration || 300);
      const renovarEmMs = Math.max(60, durationSec - 30) * 1000;

      this.liveUpdatesTimeoutId = setTimeout(() => {
        this.liveUpdatesTimeoutId = null;
        this.assinarLiveUpdates().catch(() => {});
      }, renovarEmMs);
      this.liveUpdatesTimeoutId.unref?.();
    } catch (err) {
      console.warn(
        "[MONITOR CUPONS SHOPEE] Aviso ao assinar live_updates do canal:",
        err?.message || err
      );
    }
  }

  async obterNomeCanal(sock, jid) {
    const cached = this.metadataCache.get(jid);
    if (cached && Date.now() - cached.consultadoEm < 60 * 60 * 1000) {
      return cached.nome;
    }

    if (!sock || typeof sock.newsletterMetadata !== "function") {
      return null;
    }

    try {
      const meta = await sock.newsletterMetadata("jid", jid);
      const nome = meta?.thread_metadata?.name?.text || meta?.name || null;
      if (nome) {
        this.metadataCache.set(jid, { nome, consultadoEm: Date.now() });
      }
      return nome;
    } catch (_) {
      return null;
    }
  }

  async verificarSeEhCanalAlvo(sock, remoteJid) {
    if (!remoteJid) return false;

    if (this.canalJid && remoteJid === this.canalJid) {
      return true;
    }

    const nomeCanal = await this.obterNomeCanal(sock, remoteJid);
    if (!nomeCanal) return false;

    const alvoNorm = normalizarTexto(this.canalNome || CANAL_NOME_PADRAO);
    const atualNorm = normalizarTexto(nomeCanal);

    const bateu =
      atualNorm === alvoNorm ||
      atualNorm.includes(alvoNorm) ||
      alvoNorm.includes(atualNorm);

    if (bateu) {
      if (!this.canalJid) {
        this.canalJid = remoteJid;
        this.canalNome = nomeCanal;
        salvarConfigCanal({ canalJid: remoteJid, canalNome: nomeCanal });
        this.salvarMonitores();
        console.log(
          `[MONITOR CUPONS SHOPEE] Canal "${nomeCanal}" detectado automaticamente (${remoteJid}).`
        );
        this.assinarLiveUpdates().catch(() => {});
      }
      return true;
    }

    return false;
  }

  async processarMensagemCanal(sock, message, { origem = "realtime" } = {}) {
    try {
      const remoteJid = message?.key?.remoteJid;
      if (!remoteJid || !remoteJid.endsWith("@newsletter")) return;

      const texto = extrairTextoMensagem(message.message);
      if (!texto) return;

      const ehAlvo = await this.verificarSeEhCanalAlvo(sock, remoteJid);
      if (!ehAlvo) return;

      if (!ehCupomShopee(texto)) return;

      // Verifica idade da mensagem para não reenviar histórico antigo
      const msgTimeSec = Number(message.messageTimestamp || 0);
      const msgTimeMs = msgTimeSec > 0 ? msgTimeSec * 1000 : Date.now();
      if (Date.now() - msgTimeMs > MAX_IDADE_MSG_MS) {
        return;
      }

      const msgId = message.key?.id || message.key?.server_id || "";
      const fingerprint = `txt:${normalizarTexto(texto).slice(0, 120)}:${Math.floor(msgTimeMs / 60000)}`;
      const chaveId = msgId ? `id:${msgId}` : null;

      if (
        (chaveId && this.mensagensEnviadas.has(chaveId)) ||
        this.mensagensEnviadas.has(fingerprint)
      ) {
        return;
      }

      if (chaveId) this.registrarMensagemEnviada(chaveId);
      this.registrarMensagemEnviada(fingerprint);

      if (this.monitores.size === 0) {
        this.salvarMonitores();
        return;
      }

      const atrasoSeg = Math.max(0, Math.round((Date.now() - msgTimeMs) / 1000));
      console.log(
        `[MONITOR CUPONS SHOPEE] Cupom detectado via ${origem} em "${this.canalNome}" (atraso: ${atrasoSeg}s)! Enviando para ${this.monitores.size} chat(s)...`
      );

      // Tenta baixar a imagem uma única vez com timeout curto para não atrasar o cupom
      let imagemBuffer = null;
      if (temImagem(message.message)) {
        try {
          imagemBuffer = await Promise.race([
            downloadMediaMessage(message, "buffer", {}),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error("timeout ao baixar imagem")), TIMEOUT_DOWNLOAD_IMAGEM_MS)
            ),
          ]);
        } catch (errImg) {
          console.warn(
            "[MONITOR CUPONS SHOPEE] Não foi possível baixar imagem a tempo, enviando só o texto:",
            errImg?.message
          );
        }
      }

      const mensagemFormatada = [
        "🚨 *NOVO CUPOM SHOPEE DETECTADO!*",
        `📢 Canal: *${this.canalNome}*`,
        "",
        texto,
        "",
        "_Para parar os alertas, envie /cupons-shopee_",
      ].join("\n");

      const agora = Date.now();
      let enviados = 0;

      for (const [chatId, dados] of this.monitores.entries()) {
        // Não envia cupons anteriores ao momento em que o usuário ativou o monitor
        const ativadoEmMs = Date.parse(dados.ativadoEm || 0) || 0;
        if (ativadoEmMs && msgTimeMs < ativadoEmMs - 15000) {
          continue;
        }

        try {
          await this.enviarNotificacao(chatId, mensagemFormatada, imagemBuffer);
          dados.ultimaNotificacaoEm = agora;
          enviados++;
        } catch (errEnvio) {
          console.error(
            `[MONITOR CUPONS SHOPEE] Erro ao notificar ${chatId}:`,
            errEnvio?.message || errEnvio
          );
        }
      }

      if (enviados > 0) {
        console.log(
          `[MONITOR CUPONS SHOPEE] Alerta enviado com sucesso para ${enviados} chat(s).`
        );
      }

      this.salvarMonitores();
    } catch (err) {
      console.error("[MONITOR CUPONS SHOPEE] Erro ao processar mensagem do canal:", err?.message || err);
    }
  }

  async enviarNotificacao(to, texto, imagemBuffer = null) {
    const sock = typeof this.getSock === "function" ? this.getSock() : null;
    if (!sock) {
      console.warn("[MONITOR CUPONS SHOPEE] Socket do WhatsApp não disponível para envio.");
      return;
    }

    if (Buffer.isBuffer(imagemBuffer) && imagemBuffer.length > 0) {
      if (typeof this.sendImageWithLog === "function") {
        await this.sendImageWithLog(sock, to, imagemBuffer, texto);
      } else {
        await sock.sendMessage(to, { image: imagemBuffer, caption: texto });
      }
      return;
    }

    if (typeof this.sendTextWithLog === "function") {
      await this.sendTextWithLog(sock, to, texto);
    } else {
      await sock.sendMessage(to, { text: texto });
    }
  }

  async buscarMensagensRecentesCanal(sock, count = 5) {
    // Usa o IQ <messages type="jid" count="..."/> que retorna o <plaintext> real das postagens.
    // (O newsletterFetchMessages padrão do Baileys 6.7 envia <message_updates>, que só retorna
    // atualizações de reações/visualizações sem o corpo das novas mensagens.)
    if (typeof sock.query === "function" && typeof sock.generateMessageTag === "function") {
      return await sock.query({
        tag: "iq",
        attrs: {
          id: sock.generateMessageTag(),
          type: "get",
          xmlns: "newsletter",
          to: this.canalJid,
        },
        content: [
          {
            tag: "messages",
            attrs: {
              type: "jid",
              count: String(count),
            },
          },
        ],
      });
    }

    if (typeof sock.newsletterFetchMessages === "function") {
      return await sock.newsletterFetchMessages(this.canalJid, count);
    }

    return null;
  }

  async executarRodadaPolling() {
    if (this.emExecucaoPolling) return;
    if (this.monitores.size === 0 || !this.canalJid) return;

    const sock = typeof this.getSock === "function" ? this.getSock() : null;
    if (!sock?.ws?.isOpen) {
      return;
    }

    this.emExecucaoPolling = true;
    try {
      const resultNode = await this.buscarMensagensRecentesCanal(sock, 5);
      if (!resultNode) return;

      const containerNode =
        getBinaryNodeChild(resultNode, "messages") ||
        getBinaryNodeChild(resultNode, "message_updates");
      if (!containerNode) return;

      const msgNodes = getBinaryNodeChildren(containerNode, "message");
      for (const node of msgNodes) {
        const plaintextNode = getBinaryNodeChild(node, "plaintext");
        if (!plaintextNode?.content) continue;

        try {
          const contentBuf =
            typeof plaintextNode.content === "string"
              ? Buffer.from(plaintextNode.content, "binary")
              : Buffer.from(plaintextNode.content);
          const messageProto = proto.Message.decode(contentBuf);
          const fullMessage = {
            key: {
              remoteJid: this.canalJid,
              id: node.attrs?.id || node.attrs?.message_id || node.attrs?.server_id,
              server_id: node.attrs?.server_id,
              fromMe: false,
            },
            message: messageProto,
            messageTimestamp: Number(node.attrs?.t || 0),
          };

          await this.processarMensagemCanal(sock, fullMessage, { origem: "polling" });
        } catch (errDecode) {
          console.warn(
            "[MONITOR CUPONS SHOPEE] Aviso ao decodificar mensagem do polling:",
            errDecode?.message
          );
        }
      }
    } catch (err) {
      // Silencioso em falhas pontuais de rede/socket para não poluir o log
      console.warn(
        "[MONITOR CUPONS SHOPEE] Aviso no polling do canal:",
        err?.message || err
      );
    } finally {
      this.emExecucaoPolling = false;
    }
  }
}

const monitorCuponsShopee = new MonitorCuponsShopee();

module.exports = {
  monitorCuponsShopee,
  MonitorCuponsShopee,
  ehCupomShopee,
  extrairCodigoConviteCanal,
  extrairTextoMensagem,
  normalizarTexto,
};
