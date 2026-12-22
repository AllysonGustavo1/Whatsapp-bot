const {
  monitorCuponsShopee,
  MonitorCuponsShopee,
  ehCupomShopee,
  extrairCodigoConviteCanal,
  extrairTextoMensagem,
  normalizarTexto,
} = require("./monitor");

const ALIASES = ["cupons-shopee", "cuponsshopee", "cupom-shopee", "cupomshopee"];

function parseCuponsShopeeCommand(text = "", prefix = "/") {
  if (!text || !text.startsWith(prefix)) return null;
  const [rawCmd, ...args] = text.trim().split(/\s+/);
  const cmd = rawCmd.toLowerCase().slice(prefix.length);
  if (!ALIASES.includes(cmd)) return null;

  const primeiroArg = (args[0] || "").toLowerCase();

  if (primeiroArg === "canal" || primeiroArg === "link") {
    return {
      tipo: "canal",
      valor: args.slice(1).join(" ").trim(),
    };
  }

  if (primeiroArg === "status" || primeiroArg === "info") {
    return {
      tipo: "status",
    };
  }

  // Se passou diretamente um link de canal: /cupons-shopee https://whatsapp.com/channel/...
  if (primeiroArg.includes("whatsapp.com/channel/") || primeiroArg.endsWith("@newsletter")) {
    return {
      tipo: "canal",
      valor: args.join(" ").trim(),
    };
  }

  return {
    tipo: "monitor",
  };
}

module.exports = {
  monitorCuponsShopee,
  MonitorCuponsShopee,
  parseCuponsShopeeCommand,
  ehCupomShopee,
  extrairCodigoConviteCanal,
  extrairTextoMensagem,
  normalizarTexto,
  ALIASES,
};
