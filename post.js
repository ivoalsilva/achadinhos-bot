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
  "Air Fryer 4L Mondial | 229,90 |
