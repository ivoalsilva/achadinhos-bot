import "dotenv/config";
import { Bot } from "grammy";
import fs from "node:fs";
import path from "node:path";

// ---------- Configuração ----------
const { BOT_TOKEN, CHANNEL_ID, OWNER_ID } = process.env;
const MIN_DISCOUNT = Number(process.env.MIN_DISCOUNT ?? 10);
const TZ = process.env.TZ_BOT ?? "America/Fortaleza";
const HORARIOS = (process.env.HORARIOS ?? "09:00,12:00,15:00,18:00,21:00")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean);
const DATA_FILE = path.join(process.env.DATA_DIR ?? ".", "dados.json");

if (!BOT_TOKEN || !CHANNEL_ID) {
  console.error("Faltou BOT_TOKEN ou CHANNEL_ID no arquivo .env");
  process.exit(1);
}

const bot = new Bot(BOT_TOKEN);

// ---------- Armazenamento simples em arquivo JSON ----------
// fila: ofertas esperando horário | historico: links já postados | ultimoSlot: evita postar 2x no mesmo horário
let db = { fila: [], historico: [], ultimoSlot: "" };

function carregar() {
  try {
    const lido = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    db = { ...db, ...lido };
  } catch {
    // primeira execução: arquivo ainda não existe
  }
}

function salvar() {
  const tmp = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

carregar();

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

// Data e hora atuais no fuso configurado (independe do fuso do servidor)
function agora() {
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
  return { dia: `${v("year")}-${v("month")}-${v("day")}`, hm: `${v("hour")}:${v("minute")}` };
}

// Posta a primeira oferta da fila. Retorna true se postou, false se a fila estava vazia.
async function postarProximo() {
  const oferta = db.fila.shift();
  if (!oferta) return false;
  try {
    await bot.api.sendMessage(CHANNEL_ID, montarTexto(oferta), {
      parse_mode: "HTML",
    });
  } catch (err) {
    db.fila.unshift(oferta); // devolve pra fila se falhou
    throw err;
  }
  db.historico.push(oferta.link);
  if (db.historico.length > 500) db.historico.shift();
  salvar();
  return true;
}

async function avisarDono(texto) {
  if (!OWNER_ID) return;
  try {
    await bot.api.sendMessage(OWNER_ID, texto);
  } catch (err) {
    console.error("Não consegui avisar o dono:", err.message);
  }
}

// ---------- Agendador: roda a cada 20 segundos ----------
async function checarHorario() {
  const { dia, hm } = agora();
  if (!HORARIOS.includes(hm)) return;

  const slot = `${dia} ${hm}`;
  if (db.ultimoSlot === slot) return; // já tratado esse horário
  db.ultimoSlot = slot;
  salvar();

  try {
    const postou = await postarProximo();
    console.log(`[${slot}] ${postou ? "oferta postada" : "fila vazia"}`);
    if (!postou) {
      await avisarDono(`⏰ Horário das ${hm}, mas a fila está vazia. Mande novas ofertas!`);
    } else if (db.fila.length === 0) {
      await avisarDono("⚠️ Essa foi a última oferta da fila. Mande mais pra manter o canal ativo.");
    }
  } catch (err) {
    console.error(`[${slot}] erro ao postar:`, err.message);
    await avisarDono(`❌ Erro ao postar às ${hm}: ${err.message}`);
  }
}

// ---------- Comandos ----------
// /id funciona pra qualquer um (serve pra descobrir o OWNER_ID)
bot.command("id", (ctx) => ctx.reply(`Seu ID: ${ctx.from.id}`));

// Daqui pra baixo, só o dono manda
bot.use(async (ctx, next) => {
  if (!OWNER_ID) {
    return ctx.reply("Configure o OWNER_ID no .env. Envie /id pra descobrir o seu.");
  }
  if (String(ctx.from?.id) !== String(OWNER_ID)) return;
  await next();
});

bot.command("start", (ctx) => ctx.reply(`Olá! 👋\n\n${USO}`));

bot.command("horarios", (ctx) =>
  ctx.reply(`⏰ Horários de postagem (${TZ}):\n${HORARIOS.join(", ")}`)
);

bot.command("fila", (ctx) => {
  if (db.fila.length === 0) return ctx.reply("A fila está vazia.");
  const linhas = db.fila.map(
    (o, i) => `${i + 1}. ${o.titulo} — ${brl(o.preco)} (-${o.desconto}%)`
  );
  return ctx.reply(`📋 Fila (${db.fila.length}):\n\n${linhas.join("\n")}`);
});

bot.command("remover", (ctx) => {
  const n = Number(ctx.match);
  if (!Number.isInteger(n) || n < 1 || n > db.fila.length) {
    return ctx.reply("Use: /remover N (N é o número na /fila).");
  }
  const [removida] = db.fila.splice(n - 1, 1);
  salvar();
  return ctx.reply(`🗑️ Removida: ${removida.titulo}`);
});

bot.command("limpar", (ctx) => {
  const qtd = db.fila.length;
  db.fila = [];
  salvar();
  return ctx.reply(`🧹 Fila limpa (${qtd} ofertas removidas).`);
});

bot.command("agora", async (ctx) => {
  try {
    const postou = await postarProximo();
    return ctx.reply(postou ? "✅ Postado agora no canal." : "A fila está vazia.");
  } catch (err) {
    return ctx.reply(`❌ Erro ao postar: ${err.message}`);
  }
});

// ---------- Receber ofertas (texto com |) ----------
bot.on("message:text", async (ctx) => {
  if (ctx.message.text.startsWith("/")) return ctx.reply(USO);

  const partes = ctx.message.text.split("|").map((p) => p.trim());
  if (partes.length < 4) return ctx.reply(USO);

  const [titulo, precoTxt, antigoTxt, link] = partes;
  const preco = parseBRL(precoTxt);
  const antigo = parseBRL(antigoTxt);

  if (!titulo || !preco || !antigo || !/^https?:\/\//i.test(link)) {
    return ctx.reply(`Não consegui ler a oferta.\n\n${USO}`);
  }
  if (preco >= antigo) {
    return ctx.reply("O preço atual precisa ser menor que o antigo.");
  }

  const desconto = Math.round((1 - preco / antigo) * 100);
  if (desconto < MIN_DISCOUNT) {
    return ctx.reply(
      `Desconto de ${desconto}% está abaixo do mínimo (${MIN_DISCOUNT}%). Não entrou na fila.`
    );
  }

  if (db.fila.some((o) => o.link === link) || db.historico.includes(link)) {
    return ctx.reply("Esse link já está na fila ou já foi postado. Não adicionei de novo.");
  }

  db.fila.push({ titulo, preco, antigo, link, desconto, adicionadoEm: new Date().toISOString() });
  salvar();
  return ctx.reply(`✅ Na fila! Posição ${db.fila.length} (-${desconto}%).`);
});

bot.catch((err) => {
  console.error("Erro no bot:", err.error ?? err);
});

// ---------- Início ----------
setInterval(checarHorario, 20_000);

bot.start({
  drop_pending_updates: true, // ignora mensagens acumuladas enquanto estava offline
  onStart: (info) =>
    console.log(
      `Bot @${info.username} rodando. Horários: ${HORARIOS.join(", ")} (${TZ}). Fila: ${db.fila.length}`
    ),
});
