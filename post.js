// Bot de ofertas para rodar no GitHub Actions (sem servidor ligado 24h).
// A cada execução ele: 1) lê as mensagens que você mandou pro bot, 2) posta a
// oferta do horário, se houver um horário "devido", 3) salva a fila em fila.json.
import fs from "node:fs";

const { BOT_TOKEN, CHANNEL_ID, OWNER_ID } = process.env;
const MIN_DISCOUNT = Number(process.env.MIN_DISCOUNT || 10);
const TZ = process.env.TZ_BOT || "America/Fortaleza";
const HORARIOS = (
  process.env.HORARIOS || "08:00,10:00,12:00,14:00,16:00,18:00,20:00,22:00"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
// Se a execução atrasar, ainda posta o horário até X minutos depois dele
const TOLERANCIA_MIN = Number(process.env.TOLERANCIA_MIN || 90);
const ARQUIVO = process.env.ARQUIVO_FILA || "fila.json";

if (!BOT_TOKEN || !CHANNEL_ID || !OWNER_ID) {
  console.error("Faltam os secrets BOT_TOKEN, CHANNEL_ID e/ou OWNER_ID.");
  process.exit(1);
}

// ---------- Estado (fila.json) ----------
let db = {
  fila: [],
  historico: [],
  slotsPostados: [],
  lastUpdateId: 0,
  heartbeat: "",
};

function carregar() {
  try {
    db = { ...db, ...JSON.parse(fs.readFileSync(ARQUIVO, "utf8")) };
  } catch {
    // arquivo ainda não existe: começa vazio
  }
}

function salvar() {
  fs.writeFileSync(ARQUIVO, JSON.stringify(db, null, 2) + "\n");
}

// ---------- Telegram ----------
async function tg(metodo, corpo = {}) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${metodo}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(corpo),
  });
  const data = await res.json();
  if (!data.ok) {
    const erro = new Error(`${metodo}: ${data.description}`);
    erro.codigo = data.error_code;
    throw erro;
  }
  return data.result;
}

const responder = (chat_id, text) => tg("sendMessage", { chat_id, text });

async function avisar(texto) {
  try {
    await responder(OWNER_ID, texto);
  } catch (e) {
    console.error("Não consegui avisar o dono:", e.message);
  }
}

// ---------- Utilitários ----------
const USO = [
  "Envie a oferta neste formato (separado por |):",
  "",
  "Título | preço atual | preço antigo | link de afiliado",
  "",
  "Exemplo:",
  "Air Fryer 4L Mondial | 229,90 | 399,90 | https://exemplo.com/link",
  "",
  "Ela entra na fila e é postada no próximo horário.",
  "Comandos: /fila /remover N /limpar /agora /horarios",
  "",
  "⏳ Esse bot responde a cada ~30 minutos, não na hora.",
].join("\n");

// Converte "1.299,90" ou "229,90" em número. Use sempre vírgula nos centavos.
function parseBRL(texto) {
  const limpo = String(texto)
    .replace(/[^\d,.-]/g, "")
    .replace(/\./g, "")
    .replace(",", ".");
  const n = Number(limpo);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const brl = (n) =>
  n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

const escapeHtml = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function montarTexto(o) {
  return [
    `🔥 <b>${escapeHtml(o.titulo)}</b>`,
    "",
    `💰 De <s>${brl(o.antigo)}</s> por <b>${brl(o.preco)}</b> (-${o.desconto}%)`,
    "",
    `🛒 Comprar: ${o.link}`,
    "",
    "⚠️ Preço e estoque podem mudar a qualquer momento.",
  ].join("\n");
}

// Data e hora atuais no fuso configurado
function agora() {
  if (process.env.AGORA_TESTE) {
    const [dia, hm] = process.env.AGORA_TESTE.split(" ");
    const [h, m] = hm.split(":").map(Number);
    return { dia, minutos: h * 60 + m };
  }
  const partes = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const v = (t) => partes.find((p) => p.type === t).value;
  return {
    dia: `${v("year")}-${v("month")}-${v("day")}`,
    minutos: Number(v("hour")) * 60 + Number(v("minute")),
  };
}

// ---------- Fila ----------
function adicionarOferta(texto) {
  const partes = texto.split("|").map((p) => p.trim());
  if (partes.length < 4) return USO;

  const [titulo, precoTxt, antigoTxt, link] = partes;
  const preco = parseBRL(precoTxt);
  const antigo = parseBRL(antigoTxt);

  if (!titulo || !preco || !antigo || !/^https?:\/\//i.test(link)) {
    return `Não consegui ler a oferta.\n\n${USO}`;
  }
  if (preco >= antigo) return "O preço atual precisa ser menor que o antigo.";

  const desconto = Math.round((1 - preco / antigo) * 100);
  if (desconto < MIN_DISCOUNT) {
    return `Desconto de ${desconto}% está abaixo do mínimo (${MIN_DISCOUNT}%). Não entrou na fila.`;
  }
  if (db.fila.some((o) => o.link === link) || db.historico.includes(link)) {
    return "Esse link já está na fila ou já foi postado. Não adicionei de novo.";
  }

  db.fila.push({
    titulo,
    preco,
    antigo,
    link,
    desconto,
    adicionadoEm: new Date().toISOString(),
  });
  return `✅ Na fila! Posição ${db.fila.length} (-${desconto}%).`;
}

// Posta a primeira oferta da fila. true = postou, false = fila vazia.
async function postarProximo() {
  const oferta = db.fila[0];
  if (!oferta) return false;
  await tg("sendMessage", {
    chat_id: CHANNEL_ID,
    text: montarTexto(oferta),
    parse_mode: "HTML",
  });
  db.fila.shift(); // só remove depois de postar com sucesso
  db.historico.push(oferta.link);
  if (db.historico.length > 500) db.historico.shift();
  return true;
}

// ---------- Comandos e mensagens ----------
async function tratar(texto) {
  if (!texto.startsWith("/")) return adicionarOferta(texto);

  const [cmd, ...resto] = texto.split(/\s+/);
  switch (cmd.split("@")[0].toLowerCase()) {
    case "/start":
      return `Olá! 👋\n\n${USO}`;

    case "/horarios":
      return `⏰ Horários de postagem (${TZ}):\n${HORARIOS.join(", ")}`;

    case "/fila": {
      if (db.fila.length === 0) return "A fila está vazia.";
      const linhas = db.fila.map(
        (o, i) => `${i + 1}. ${o.titulo} — ${brl(o.preco)} (-${o.desconto}%)`
      );
      return `📋 Fila (${db.fila.length}):\n\n${linhas.join("\n")}`;
    }

    case "/remover": {
      const n = Number(resto[0]);
      if (!Number.isInteger(n) || n < 1 || n > db.fila.length) {
        return "Use: /remover N (N é o número na /fila).";
      }
      const [removida] = db.fila.splice(n - 1, 1);
      return `🗑️ Removida: ${removida.titulo}`;
    }

    case "/limpar": {
      const qtd = db.fila.length;
      db.fila = [];
      return `🧹 Fila limpa (${qtd} ofertas removidas).`;
    }

    case "/agora":
      try {
        return (await postarProximo())
          ? "✅ Postado agora no canal."
          : "A fila está vazia.";
      } catch (e) {
        return `❌ Erro ao postar: ${e.message}`;
      }

    default:
      return USO;
  }
}

async function processarMensagens() {
  const updates = await tg("getUpdates", {
    offset: db.lastUpdateId + 1,
    timeout: 0,
    allowed_updates: ["message"],
  });

  for (const u of updates) {
    db.lastUpdateId = u.update_id;
    const m = u.message;
    if (!m?.text) continue;

    // /id funciona pra qualquer um (serve pra descobrir o OWNER_ID)
    if (m.text.trim().toLowerCase().startsWith("/id")) {
      await responder(m.chat.id, `Seu ID: ${m.from.id}`);
      continue;
    }
    if (String(m.from?.id) !== String(OWNER_ID)) continue;

    try {
      const resposta = await tratar(m.text.trim());
      if (resposta) await responder(m.chat.id, resposta);
    } catch (e) {
      console.error("Erro ao tratar mensagem:", e.message);
    }
  }
  console.log(`Mensagens lidas: ${updates.length}`);
}

// ---------- Horários ----------
async function processarHorarios() {
  const { dia, minutos } = agora();

  for (const h of HORARIOS) {
    const [hh, mm] = h.split(":").map(Number);
    const slotMin = hh * 60 + mm;
    const slot = `${dia} ${h}`;

    if (slotMin > minutos) continue; // ainda não chegou
    if (minutos - slotMin > TOLERANCIA_MIN) continue; // passou demais, perdeu
    if (db.slotsPostados.includes(slot)) continue; // já tratado

    try {
      const postou = await postarProximo();
      db.slotsPostados.push(slot);
      db.slotsPostados = db.slotsPostados.slice(-30);
      console.log(`[${slot}] ${postou ? "oferta postada" : "fila vazia"}`);

      if (!postou) {
        await avisar(`⏰ Horário das ${h}, mas a fila está vazia. Mande novas ofertas!`);
      } else if (db.fila.length === 0) {
        await avisar("⚠️ Essa foi a última oferta da fila. Mande mais pra manter o canal ativo.");
      }
    } catch (e) {
      // não marca o horário como feito: tenta de novo na próxima execução
      console.error(`[${slot}] erro ao postar: ${e.message}`);
      await avisar(`❌ Erro ao postar às ${h}: ${e.message}`);
    }
  }
}

// ---------- Execução ----------
carregar();

try {
  await processarMensagens();
} catch (e) {
  console.error(`Erro ao ler mensagens: ${e.message}`);
  if (e.codigo === 409) {
    console.error("Conflito: outro bot está lendo mensagens (pare o bot do PM2 no PC).");
  }
}

await processarHorarios();

// "batimento": 1 commit por dia mantém o agendamento ativo no GitHub
db.heartbeat = agora().dia;
salvar();
