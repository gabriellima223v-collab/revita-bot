// Robô de WhatsApp da Clínica Revita
// - Agendamento, consulta e cancelamento de sessões pela conversa
// - Envia as mensagens da fila (confirmações, lembretes, avisos para a dona)
// - Sessão do WhatsApp guardada no banco (não precisa escanear o QR de novo a cada reinício)
const express = require('express');
const QRCode = require('qrcode');
const pino = require('pino');
const {
  default: makeWASocket, DisconnectReason, initAuthCreds, BufferJSON, proto,
  makeCacheableSignalKeyStore, fetchLatestBaileysVersion, downloadMediaMessage,
} = require('@whiskeysockets/baileys');

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_KEY;
const SECRET = process.env.BOT_SECRET;
const SITE = process.env.SITE_URL || 'https://revita-clinica.vercel.app';
const PORT = process.env.PORT || 3000;
const logger = pino({ level: 'warn' });

/* ---------------- Banco (Supabase RPC) ---------------- */
async function rpc(fn, args) {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: SB_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {}),
  });
  const t = await r.text();
  let j = null; try { j = t ? JSON.parse(t) : null; } catch { j = t; }
  if (!r.ok) throw new Error((j && j.message) || `Erro ${r.status}`);
  return j;
}
const estado = (e) => rpc('bot_estado', { s: SECRET, e }).catch(() => {});

/* ---------------- Sessão do WhatsApp no banco ---------------- */
async function authNoBanco() {
  const ler = async (k) => { const v = await rpc('bot_auth_ler', { s: SECRET, p_k: k }); return v ? JSON.parse(v, BufferJSON.reviver) : null; };
  const gravar = (itens) => rpc('bot_auth_gravar', { s: SECRET, itens });
  const creds = (await ler('creds')) || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const ks = ids.map((id) => `${type}-${id}`);
          const raw = ks.length ? await rpc('bot_auth_ler_varios', { s: SECRET, ks }) : {};
          const out = {};
          ids.forEach((id) => {
            const t = raw[`${type}-${id}`];
            let v = t ? JSON.parse(t, BufferJSON.reviver) : null;
            if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
            out[id] = v;
          });
          return out;
        },
        set: async (data) => {
          const itens = {};
          for (const cat in data) for (const id in data[cat]) {
            const v = data[cat][id];
            itens[`${cat}-${id}`] = v ? JSON.stringify(v, BufferJSON.replacer) : null;
          }
          if (Object.keys(itens).length) await gravar(itens);
        },
      },
    },
    saveCreds: () => gravar({ creds: JSON.stringify(creds, BufferJSON.replacer) }),
  };
}

/* ---------------- Datas e horários (Brasília) ---------------- */
const pad = (n) => String(n).padStart(2, '0');
const agoraBR = () => new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const DIAS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const DIAS_L = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const MESES_L = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const fmtData = (s) => { const d = parse(s); return `${DIAS[d.getDay()]}, ${pad(d.getDate())}/${pad(d.getMonth() + 1)}`; };
// "Hoje, quinta 10/12", "Amanhã, sexta 11/12", "Segunda 14/12"
const fmtDiaBR = (k) => {
  const h = agoraBR(); h.setHours(0, 0, 0, 0); const h0 = ymd(h); h.setDate(h.getDate() + 1); const h1 = ymd(h);
  const x = parse(k), sem = DIAS_L[x.getDay()].replace('-feira', ''), dm = `${pad(x.getDate())}/${pad(x.getMonth() + 1)}`;
  return k === h0 ? `Hoje, ${sem} ${dm}` : k === h1 ? `Amanhã, ${sem} ${dm}` : `${sem[0].toUpperCase() + sem.slice(1)} ${dm}`;
};
const dataLonga = (s) => { const d = parse(s); return `${DIAS_L[d.getDay()]}, ${d.getDate()} de ${MESES_L[d.getMonth()]}`; };
const toMin = (h) => { const [a, b] = h.split(':').map(Number); return a * 60 + b; };
const pausaDe = (cfg) => (cfg && cfg.pausa != null && cfg.pausa !== '' ? +cfg.pausa : 10);
const ocupa = (m, cfg) => (+m || 0) + pausaDe(cfg);
const brl = (v) => Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

function slotsDoDia(pro, data) {
  const dow = parse(data).getDay(); const b = (pro.bloqueios || {})[data];
  if (b === 'dia') return [];
  return (((pro.extras || {})[data]) || (pro.slots || {})[dow] || []).filter((h) => !(Array.isArray(b) && b.includes(h))).slice().sort();
}
// Horários seguem a duração da consulta: dentro de cada período de trabalho do profissional,
// a primeira começa no início do período e as próximas logo depois da anterior (duração + pausa).
function livres(cfg, ocup, data, min, pro) {
  const base = slotsDoDia(pro, data); if (!base.length) return [];
  min = +min || 50;
  const p0 = ((cfg.profs || [])[0] || {}).id, P = +pro.passo || +cfg.passo || 60, Z = pro.pausa != null && pro.pausa !== '' ? +pro.pausa : pausaDe(cfg), now = agoraBR();
  const hojeMin = data === ymd(now) ? now.getHours() * 60 + now.getMinutes() : -1;
  const oc = ocup.filter((o) => (o.pro || p0) === pro.id && o.data === data).map((o) => [toMin(o.hora), toMin(o.hora) + (+o.min || 0) + Z]);
  const blocos = [];
  base.map(toMin).sort((a, b) => a - b).forEach((c) => { const u = blocos[blocos.length - 1]; if (u && u[1] === c) u[1] = c + P; else blocos.push([c, c + P]); });
  const out = [];
  blocos.forEach(([a, b]) => {
    let t = a, g = 0;
    while (t + min <= b && g++ < 200) {
      const hit = oc.find(([x, y]) => t < y && t + min + Z > x);
      if (hit) { t = Math.max(t + 1, hit[1]); continue; }
      if (t > hojeMin) out.push(`${pad(Math.floor(t / 60))}:${pad(t % 60)}`);
      t += min + Z;
    }
  });
  return out;
}
// até quando o profissional deixa marcar: N semanas a partir de hoje (padrão 8) ou até uma data
function limitePro(pro) {
  if (/^\d{4}-\d{2}-\d{2}$/.test((pro && pro.ate) || '')) return pro.ate;
  const w = Math.min(52, Math.max(1, +(pro && pro.semanas) || 8));
  const x = agoraBR(); x.setHours(0, 0, 0, 0); x.setDate(x.getDate() + w * 7 - 1); return ymd(x);
}
// valor e duração deste profissional (em branco = padrão do atendimento)
function svcPro(s, pro) {
  const v = ((pro && pro.valores) || {})[s.id] || {};
  const preco = v.preco === '' || v.preco == null || isNaN(+v.preco) ? s.preco : +v.preco;
  const min = +v.min >= 10 ? +v.min : s.min;
  return { ...s, preco, min };
}
function cpfOk(c) {
  c = String(c || '').replace(/\D/g, '');
  if (c.length !== 11 || /^(\d)\1+$/.test(c)) return false;
  const dv = (n) => { let t = 0; for (let i = 0; i < n; i++) t += +c[i] * (n + 1 - i); const r = (t * 10) % 11; return r === 10 ? 0 : r; };
  return dv(9) === +c[9] && dv(10) === +c[10];
}

/* ---------------- Conversa ---------------- */
const conversas = new Map(); // jid -> { etapa, d, t }
const pausados = new Map();  // jid -> até quando (a psicóloga assumiu a conversa)
let BOT = { ligado: true, ignorar: [] }, DONA = '', PSI = 'a psicóloga', AUDIO_KEY = process.env.AUDIO_KEY || '';
const MENU = (nome) => `Olá${nome ? ', ' + nome : ''}! 🌸 Aqui é o atendimento automático da *Clínica Revita*.

Me conte o que você precisa (ex.: _quero marcar amanhã à tarde_) ou mande o *número*:
*1* · Agendar uma consulta
*2* · Ver minhas consultas
*3* · Cancelar uma consulta
*4* · Falar com uma pessoa da clínica

Se preferir, agende pelo site: ${SITE}`;
const lista = (itens) => itens.map((x, i) => `*${i + 1}* · ${x}`).join('\n');
const RODAPE = '\n\n_Mande *0* para voltar ao menu._';


/* ---------------- Entender o que a pessoa escreveu (sem precisar de número) ---------------- */
const N = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9:/ ]+/g, ' ').replace(/\s+/g, ' ').trim();
const R = (t, re) => new RegExp(re).test(t);
// erros de digitação comuns ("consuta", "orario", "amanhan"): troca pela palavra conhecida mais parecida
const DICIO = 'marcar agendar agendamento consulta consultas horario horarios cancelar desmarcar remarcar amanha hoje segunda terca quarta quinta sexta sabado domingo manha tarde noite presencial online atendente obrigado obrigada valor valores preco endereco confirmar confirmo presenca sessao psicologa psicologo doutor doutora semana proxima proximo disponivel falar clinica minha queria gostaria preciso depois primeiro primeira qualquer outro outra pessoa video chamada atendimento comparecer estarei'.split(' ');
const DICIO_SET = new Set(DICIO);
function dist(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  const m = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) m[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) m[i][j] = Math.min(m[i][j], m[i - 2][j - 2] + 1);
  }
  return m[a.length][b.length];
}
const EXTENSO = { um: '1', uma: '1', dois: '2', duas: '2', tres: '3', quatro: '4', cinco: '5', seis: '6', sete: '7', oito: '8', nove: '9', dez: '10' };
function corrige(t) {
  if (EXTENSO[t]) return EXTENSO[t];
  return t.split(' ').map((w) => {
    if (w.length < 5 || /\d/.test(w) || DICIO_SET.has(w)) return w;
    const lim = w.length >= 8 ? 2 : 1;
    let best = w, bd = lim + 1;
    for (const k of DICIO) { const x = dist(w, k); if (x < bd) { bd = x; best = k; } }
    return bd <= lim ? best : w;
  }).join(' ');
}
const SIM = /^(1|s|sim|ss|pode|pode ser|confirm\w*|ok|okay|isso|isso mesmo|quero|fechado|certo|beleza|blz|perfeito|claro|com certeza|bora|vamos|ta bom|tudo bem|otimo|show|positivo|exato|correto|aham|uhum)\b/;
const NAO = /^(2|n|nao|no|negativo|outro|outra|mudar|trocar|errado|nada|deixa)\b/;
function intencao(t) {
  if (!t) return '';
  if (R(t, '\\b(remarc|reagend|adiar|mudar (o |a |meu |minha )?(horario|data|dia|consulta)|trocar (o |a |meu |minha )?(horario|data|dia|consulta)|outro (dia|horario) (para|pra) (minha|a) consulta)')) return 'remarcar';
  if (R(t, '\\b(cancel|desmarc|desist)') || R(t, '\\bnao (vou|vai|irei) (poder|conseguir|dar|mais)|\\bnao (posso|consigo) (ir|comparecer)|\\bnao vou (ir|comparecer)')) return 'cancelar';
  if (R(t, '\\b(confirmo|confirmada|confirmado|confirmar (a |minha )?(presenca|consulta)|vou sim|estarei (la|ai|presente)|vou (comparecer|estar (la|ai))|pode confirmar|confirmar presenca|presenca confirmada)')) return 'presenca';
  if (R(t, '\\b(atendente|humano|secretari|recepc|pessoa de verdade|pessoa real|falar com (alguem|voces|a clinica|uma pessoa|atend)|conversar com (alguem|voces)|me liga|ligar pra|duvida|reclama)')) return 'falar';
  if (R(t, '\\b(minhas? (consulta|sess|agendament|horario|reserva)|meus? (agendament|horario)|(tenho|tem) (alguma |uma )?(consulta|sessao|horario) marcad|quando e (a )?minha|ver (a |as )?(minha|meu)|ja (estou|to|esta) marcad|que horas (e|eh) (a )?minha|consultar (minha|meu))')) return 'minhas';
  if (URGENTE.test(t)) return 'agendar';
  if (R(t, '\\b(preco|precos|valor|quanto (e|custa|fica|sai|cobra)|custa|custo|pagamento|pagar|pix|cartao|convenio|plano de saude|tabela)')) return 'valores';
  if (R(t, '\\b(endereco|onde (fica|e|voces)|localiza|como (chego|chegar)|fica onde|qual (o )?local|rua)')) return 'endereco';
  if (URGENTE.test(t)) return 'agendar';
  if (R(t, '\\b(marc|agend|consult|horari|vaga|disponi|reserv|sess|atendiment|encaix|avaliac|retorno|quero (ser atendid|passar|fazer|uma|um)|preciso de (uma|um)|tem (dia|data|como))')) return 'agendar';
  if (R(t, '\\b(obrigad|valeu|agradec|brigad)')) return 'obrigado';
  if (R(t, '^(oi+|ola|opa|e ai|eai|bom dia|boa tarde|boa noite|hey|hi|hello|menu|inicio|voltar|0|tudo bem|alo)\\b')) return 'oi';
  return '';
}
const URGENTE = /\b(o quanto antes|quanto antes|o mais (rapido|cedo|breve|logo)|mais (rapido|cedo) possivel|o mais rapido possivel|urgente|urgencia|com urgencia|logo que (der|puder|possivel)|primeiro horario|proxim[oa] (horario|vaga|data|dia livre)|mais proxim[oa]|assim que (der|puder|tiver)|o quanto antes possivel|preciso logo|pra ja|para ja|hoje mesmo|essa semana|esta semana|nao posso esperar|o primeiro que tiver|primeira vaga|vaga mais proxim[oa])\b/;
const PARADAS = new Set(['dr', 'dra', 'doutor', 'doutora', 'de', 'da', 'do', 'das', 'dos', 'com', 'e', 'a', 'o', 'para', 'pra', 'em', 'na', 'no', 'consulta', 'sessao', 'atendimento', 'min', 'minutos']);
const raiz = (w) => w.slice(0, Math.max(4, Math.min(6, w.length - 1)));
// qual opção a pessoa citou (por palavra ou pedaço de palavra); -1 se nenhuma ou empate
function qualOpcao(t, textos) {
  const pal = t.split(' ').filter((w) => w.length >= 3 && !PARADAS.has(w));
  if (!pal.length) return -1;
  const notas = textos.map((x) => {
    const ws = N(x).split(' ').filter((w) => w.length >= 3 && !PARADAS.has(w));
    return ws.reduce((n, w) => n + (pal.some((p) => p === w) ? 2 : pal.some((p) => p.length >= 4 && raiz(p) === raiz(w)) ? 1 : 0), 0);
  });
  const max = Math.max(...notas);
  if (max <= 0 || notas.filter((n) => n === max).length > 1) return -1;
  return notas.indexOf(max);
}
const numeroOpcao = (t, n) => { const m = t.match(/^(?:opcao |numero |o |a )?(\d{1,2})(?:o|a)?$/); const i = m ? +m[1] : 0; return i >= 1 && i <= n ? i - 1 : -1; };
const ORD = ['primeir', 'segund', 'terceir', 'quart', 'quint', 'sext', 'setim', 'oitav'];
function ordinal(t, n) { if (R(t, '\\b(ultim)')) return n - 1; const i = ORD.findIndex((o) => R(t, `\\b${o}[oa]\\b`)); return i >= 0 && i < n ? i : -1; }
const SEMANA = [['domingo', 'dom'], ['segunda', 'seg'], ['terca', 'ter'], ['quarta', 'qua'], ['quinta', 'qui'], ['sexta', 'sex'], ['sabado', 'sab']];
// data citada: hoje, amanhã, depois de amanhã, dia da semana, "dia 15", "15/12"
function dataCitada(t) {
  const hoje = agoraBR(); hoje.setHours(0, 0, 0, 0);
  const mais = (n) => { const x = new Date(hoje); x.setDate(x.getDate() + n); return ymd(x); };
  if (R(t, '\\bdepois de amanha\\b')) return { datas: [mais(2)] };
  if (R(t, '\\bamanha\\b')) return { datas: [mais(1)] };
  if (R(t, '\\bhoje\\b')) return { datas: [mais(0)] };
  let m = t.match(/\b(\d{1,2})\s*\/\s*(\d{1,2})\b/);
  if (m) { const ano = hoje.getFullYear(); let x = new Date(ano, +m[2] - 1, +m[1]); if (x < hoje) x = new Date(ano + 1, +m[2] - 1, +m[1]); return { datas: [ymd(x)] }; }
  m = t.match(/\bdia (\d{1,2})\b/);
  if (m) { let x = new Date(hoje.getFullYear(), hoje.getMonth(), +m[1]); if (x < hoje) x = new Date(hoje.getFullYear(), hoje.getMonth() + 1, +m[1]); return { datas: [ymd(x)] }; }
  const i = SEMANA.findIndex(([l, c]) => R(t, `\\b(${l}|${c})\\b`) && !(c === 'seg' && R(t, '\\bsegundo\\b')));
  if (i >= 0) { const prox = R(t, '\\b(proxima|que vem)\\b') ? 7 : 0; const out = []; for (let k = 0; k < 35; k++) { const x = new Date(hoje); x.setDate(x.getDate() + k); if (x.getDay() === i) out.push(ymd(x)); } return { datas: prox ? out.slice(1) : out, dow: i }; }
  if (R(t, '\\b(semana que vem|proxima semana)\\b')) { const out = []; for (let k = 1; k < 15; k++) { const x = new Date(hoje); x.setDate(x.getDate() + k); if (k > 7 - hoje.getDay()) out.push(ymd(x)); } return { datas: out.slice(0, 7) }; }
  return null;
}
// horário citado: "14h", "14:30", "às 9", "9 horas"; ou período: manhã/tarde/noite
function horaCitada(t) {
  let m = t.match(/\b(\d{1,2})\s*(?::|h)\s*(\d{2})?\b/) || t.match(/\b(?:as|a|pras|para as|lá pelas|pelas|umas|depois das|antes das) (\d{1,2})(?:\s*(?:horas?|hrs?))?\b/) || t.match(/\b(\d{1,2}) ?(?:horas?|hrs?)\b/);
  let h = null;
  if (m) { let a = +m[1]; const b = +(m[2] || 0); if (a >= 0 && a <= 23 && b < 60) { if (a >= 1 && a <= 7 && R(t, '\\b(tarde|noite)\\b')) a += 12; h = a * 60 + b; } }
  const per = R(t, '\\b(manha|cedo|cedinho)\\b') ? [0, 720] : R(t, '\\b(tarde|almoco)\\b') ? [720, 1080] : R(t, '\\b(noite|final do dia|fim do dia)\\b') ? [1080, 1440] : null;
  if (h == null && !per) return null;
  return { min: h, per, depois: R(t, '\\bdepois d'), antes: R(t, '\\bantes d') };
}
function filtraHoras(horas, hc) {
  if (!hc) return horas;
  let hs = horas;
  if (hc.per) hs = hs.filter((x) => toMin(x) >= hc.per[0] && toMin(x) < hc.per[1]);
  if (hc.min != null && hc.depois) hs = hs.filter((x) => toMin(x) >= hc.min);
  else if (hc.min != null && hc.antes) hs = hs.filter((x) => toMin(x) < hc.min);
  return hs;
}
const MOD_ON = '\\b(online|on line|video|videochamada|chamada|remot|distancia|internet|zoom|meet|virtual|de casa)';
const MOD_PRES = '\\b(presencial|pessoalmente|pessoal|clinica|consultorio|ir ai|ir la|ai na|no local|ao vivo)';
const modCitada = (t) => (R(t, MOD_ON) ? 'online' : R(t, MOD_PRES) ? 'presencial' : '');

async function responder(sock, jid, fone, texto) {
  const msg = texto.trim();
  const t = corrige(N(msg));
  let c = conversas.get(jid);
  const nova = !c || Date.now() - c.t > 3 * 60 * 60 * 1000; // idosos podem demorar: a conversa fica aberta por 3 horas
  const SAUDACAO = /^(oi+|ola|opa|e ai|eai|bom dia|boa tarde|boa noite|hey|hi|hello|alo|tudo bem|oi tudo bem|ola tudo bem)( tudo bem)?$/;
  if (nova || ['0', 'menu', 'inicio', 'voltar', 'cancelar tudo', 'sair'].includes(t) || SAUDACAO.test(t)) {
    c = { etapa: 'menu', d: { cpf: c && c.d.cpf, nome: c && c.d.nome, fone: (c && c.d.fone) || fone } };
    conversas.set(jid, c);
  }
  c.t = Date.now();
  const d = c.d;
  const it = intencao(t);
  const errosAntes = c.erros || 0; c.erros = 0;
  // não entendeu de novo: na 3ª vez chama uma pessoa da clínica
  const naoEntendi = (ajuda) => {
    c.erros = errosAntes + 1;
    if (c.erros >= 3) return vaiPara('falar', 'Parece que está difícil por aqui, desculpe! 😊 ');
    return `${ajuda}${c.erros === 2 ? '\n\nSe preferir, mande *4* que uma pessoa da clínica te atende.' : ''}${RODAPE}`;
  };
  // procura o cadastro pelo número do WhatsApp para não precisar pedir CPF
  const identifica = async (prox) => {
    if (d.cpf) return seguir(prox);
    let achados = [];
    try { if (d.fone) achados = await rpc('bot_pacientes_por_tel', { s: SECRET, p_tel: d.fone }); } catch {}
    if (achados.length === 1) { d.cpf = achados[0].cpf; d.nome = achados[0].nome; d.peloTel = true; return seguir(prox); }
    if (achados.length > 1) {
      d.quem = achados; d.depois = prox; c.etapa = 'quem';
      return `${prox === 'agendar' ? 'Para quem é a consulta?' : 'De quem são as consultas?'}\n\n${lista([...achados.map((a) => a.nome), 'Outra pessoa'])}${RODAPE}`;
    }
    return pedeCpf(prox);
  };
  const outraPessoa = R(t, '\\b(outra pessoa|(para|pra|pro|p) (a |o )?(minha|meu) (mae|pai|esposa|marido|mulher|filh|av|irma|irmao|tia|tio|sogr|neta|neto|sobrinh|cunhad|genro|nora|amig)|nao e (pra|para) mim|e pra outra)');
  const pedeCpf = (prox) => { c.etapa = 'cpf'; d.depois = prox; return `Para isso, me diga seu *CPF* (só os números).${RODAPE}`; };
  const pedeFone = (prox) => { c.etapa = 'fone'; d.depois = prox; return `Me diga seu *WhatsApp com DDD* (ex.: 11 98765-4321).${RODAPE}`; };
  const seguir = async (prox) => {
    if (!d.fone) return pedeFone(prox);
    if (prox === 'agendar') return iniciaAgenda();
    if (prox === 'minhas') return minhas();
    if (prox === 'cancelar') return listaCancelar();
    return MENU(d.nome);
  };
  // guarda o que a pessoa já contou (profissional, atendimento, dia, horário, presencial/online) para pular etapas
  const capta = () => {
    d.pref = d.pref || {};
    const dc = dataCitada(t); if (dc) d.pref.data = dc;
    const hc = horaCitada(t); if (hc) d.pref.hora = hc;
    const m = modCitada(t); if (m) d.pref.mod = m;
    d.pref.txt = ((d.pref.txt || '') + ' ' + t).trim();
    if (URGENTE.test(t)) d.pref.logo = true;
  };
  // os primeiros horários livres (até 2 por dia), para quem quer o quanto antes
  const proximos = (pre = '') => {
    const hoje = agoraBR(); hoje.setHours(0, 0, 0, 0);
    const lim = limitePro(d.pro), out = [];
    for (let i = 0; i < 366 && out.length < 6; i++) {
      const x = new Date(hoje); x.setDate(x.getDate() + i); const k = ymd(x);
      if (k > lim) break;
      livres(d.cfg, d.ocup, k, d.servico.min, d.pro).slice(0, 2).forEach((h) => { if (out.length < 6) out.push({ data: k, hora: h }); });
    }
    if (d.pref) delete d.pref.logo;
    if (!out.length) { c.etapa = 'menu'; return `${pre}Sinto muito, no momento não há horários livres com ${d.pro.nome} até ${fmtData(lim)}. 😔 Mande *4* que uma pessoa da clínica te ajuda a encontrar um horário.`; }
    d.rapidos = out; c.etapa = 'rapido';
    return `${pre}Claro! Vamos achar o horário mais próximo para você. 💜\nEstes são os primeiros horários livres com *${d.pro.nome}*:\n\n${lista([...out.map((o) => `${fmtDiaBR(o.data)} às *${o.hora}*`), 'Ver outros dias'])}\n\n_É só mandar o número._${RODAPE}`;
  };
  const carregaCfg = async () => { const st = await rpc('site_estado'); d.cfg = st.cfg; d.ocup = st.ocup || []; };

  const iniciaAgenda = async () => {
    const info = await rpc('paciente_info', { p_cpf: d.cpf });
    if (info && info.existe) { d.nome = info.nome; d.existe = true; return escolheServico(`Que bom te ver de novo, ${info.nome.split(' ')[0]}! 💜${d.peloTel ? '\n_(Se a consulta for para outra pessoa, mande *outra pessoa*.)_' : ''}\n\n`); }
    d.existe = false; c.etapa = 'nome';
    return `Primeira vez na Revita? Seja bem-vinda(o)! ✿\nQual é o seu *nome completo*?${RODAPE}`;
  };
  const escolheServico = async (pre = '') => {
    await carregaCfg();
    d.pros = (d.cfg.profs || []).filter((p) => p.ativo !== false && (p.servicos || []).length);
    if (!d.pros.length) { c.etapa = 'menu'; return 'No momento não há profissionais com agenda aberta. Mande *4* para falar com a clínica.'; }
    const txt = (d.pref || {}).txt || '';
    let i = d.pros.length === 1 ? 0 : qualOpcao(txt, d.pros.map((p) => `${p.nome} ${p.esp || ''}`));
    if (i < 0 && txt) { // citou só o atendimento: fica com quem faz esse atendimento
      const svcs = (d.cfg.servicos || []).filter((s) => s.ativo !== false);
      const si = qualOpcao(txt, svcs.map((s) => s.nome));
      if (si >= 0) { const quem = d.pros.filter((p) => p.servicos.includes(svcs[si].id)); if (quem.length === 1) i = d.pros.indexOf(quem[0]); else if (quem.length > 1) d.pros = quem; }
    }
    if (i >= 0) { d.pro = d.pros[i]; return listaServicos(pre); }
    c.etapa = 'pro';
    return `${pre}Com qual profissional você quer marcar?\n\n${lista(d.pros.map((p) => `${p.nome}${p.esp ? ' — ' + p.esp : ''}`))}\n\n_Pode mandar o número ou o nome._${RODAPE}`;
  };
  const listaServicos = (pre = '') => {
    d.servicos = (d.cfg.servicos || []).filter((s) => s.ativo !== false && (d.pro.servicos || []).includes(s.id)).map((s) => svcPro(s, d.pro));
    const i = d.servicos.length === 1 ? 0 : qualOpcao((d.pref || {}).txt || '', d.servicos.map((s) => s.nome));
    if (i >= 0) { d.servico = d.servicos[i]; return perguntaMod(`${pre}*${d.servico.nome}* com ${d.pro.nome}. `); }
    c.etapa = 'servico';
    return `${pre}Qual atendimento com *${d.pro.nome}*?\n\n${lista(d.servicos.map((s) => `${s.nome} — ${s.min} min · ${brl(s.preco)}`))}${RODAPE}`;
  };
  const perguntaMod = (pre = '') => {
    if ((d.pref || {}).mod) { d.mod = d.pref.mod; delete d.pref.mod; return escolheDia(pre); }
    c.etapa = 'mod';
    return `${pre}Vai ser:\n\n*1* · Presencial (na clínica)\n*2* · Online (chamada de vídeo)${RODAPE}`;
  };
  const escolheDia = (pre = '') => {
    const hoje = agoraBR(); hoje.setHours(0, 0, 0, 0);
    const pref = d.pref || {};
    const lim = limitePro(d.pro);
    if (pref.logo && !pref.data) return proximos(pre);
    if (pref.data && pref.data.datas.every((k) => k > lim)) { delete pref.data; pre += `A agenda de ${d.pro.nome} está aberta até *${dataLonga(lim)}*. 🙂\n\n`; }
    if (pref.data) { // a pessoa já disse o dia
      const quer = pref.data; delete pref.data;
      const ok = quer.datas.find((k) => filtraHoras(livres(d.cfg, d.ocup, k, d.servico.min, d.pro), pref.hora).length);
      if (ok) return mostraHoras(ok, pre);
      pre += `Não tenho horário livre ${quer.datas.length === 1 ? 'em *' + dataLonga(quer.datas[0]) + '*' : quer.dow != null ? `com ${d.pro.nome} ${quer.dow === 0 || quer.dow === 6 ? 'no' : 'na'} *${DIAS_L[quer.dow].replace('-feira', '')}*` : 'nesse dia'}${pref.hora ? ' nesse horário' : ''}. 😕\n\n`;
      delete pref.hora;
    }
    const dias = [];
    for (let i = 0; i < 366 && dias.length < 8; i++) {
      const x = new Date(hoje); x.setDate(x.getDate() + i); const k = ymd(x);
      if (k > lim) break;
      if (filtraHoras(livres(d.cfg, d.ocup, k, d.servico.min, d.pro), pref.hora).length) dias.push(k);
    }
    if (!dias.length && pref.hora) { delete pref.hora; return escolheDia(pre); }
    if (!dias.length) { c.etapa = 'menu'; return `${pre}Sinto muito, não encontrei horários livres com ${d.pro.nome} até ${fmtData(lim)}. 😔 Mande *1* para escolher outro profissional ou *4* para falar com a clínica.`; }
    d.dias = dias; c.etapa = 'dia';
    return `${pre}Qual dia fica melhor?\n\n${lista(dias.map(fmtDiaBR))}\n\n_Pode mandar o número ou escrever, ex.: amanhã, sexta, dia 20._${RODAPE}`;
  };
  const mostraHoras = (k, pre = '') => {
    d.data = k;
    const todas = livres(d.cfg, d.ocup, k, d.servico.min, d.pro);
    const hc = (d.pref || {}).hora; if (d.pref) delete d.pref.hora;
    if (hc && hc.min != null && !hc.depois && !hc.antes) {
      const h = `${pad(Math.floor(hc.min / 60))}:${pad(hc.min % 60)}`;
      if (todas.includes(h)) { d.hora = h; return resumo(pre); }
      const perto = todas.slice().sort((a, b) => Math.abs(toMin(a) - hc.min) - Math.abs(toMin(b) - hc.min)).slice(0, 4).sort();
      if (perto.length) { d.horas = perto; c.etapa = 'hora'; return `${pre}Às ${h} não está livre em *${dataLonga(k)}*. Os mais próximos:\n\n${lista(perto)}\n\n_Mande *outro dia* para ver outras datas._${RODAPE}`; }
    }
    const f = filtraHoras(todas, hc);
    d.horas = f.length ? f : todas; c.etapa = 'hora';
    return `${pre}Horários livres em *${dataLonga(k)}*:\n\n${lista(d.horas)}\n\n_Pode mandar o número ou o horário (ex.: 14h). *Outro dia* para trocar a data._${RODAPE}`;
  };
  const resumo = (pre = '') => {
    c.etapa = 'confirma';
    return `${pre}Confere os dados:\n\n👤 ${d.nome}\n🩺 ${d.pro.nome}${d.pro.esp ? ' · ' + d.pro.esp : ''}\n💜 ${d.servico.nome} · ${d.mod}\n📅 ${dataLonga(d.data)} às ${d.hora}\n💰 ${brl(d.servico.preco)}\n\n*1* · Confirmar agendamento\n*2* · Escolher outro horário`;
  };
  const minhas = async () => {
    try {
      const r = await rpc('minhas_sessoes', { p_cpf: d.cpf, p_tel: d.fone });
      const hoje = ymd(agoraBR());
      const prox = r.sessoes.filter((s) => s.data >= hoje && ['agendado', 'confirmado'].includes(s.status));
      c.etapa = 'menu';
      if (!prox.length) return `Você não tem consultas marcadas, ${r.pac.nome.split(' ')[0]}. Quer agendar? É só me dizer o dia que prefere. 🙂`;
      if (!d.cfg) await carregaCfg();
      const nomeSvc = (id) => ((d.cfg || {}).servicos || []).find((s) => s.id === id)?.nome || 'Sessão';
      return `Suas próximas consultas:\n\n${prox.map((s) => `📅 *${dataLonga(s.data)}* às ${s.hora}\n🩺 ${s.proNome || ''}\n${nomeSvc(s.servico)} · ${s.mod}\n${s.status === 'confirmado' ? '✅ Confirmada' : '⏳ Aguardando confirmação'}`).join('\n\n')}\n\nPara cancelar ou remarcar, é só me dizer. Mande *0* para o menu.`;
    } catch (e) { c.etapa = 'menu'; return `${e.message}\n\nMande *0* para o menu.`; }
  };
  const listaCancelar = async () => {
    try {
      const r = await rpc('minhas_sessoes', { p_cpf: d.cpf, p_tel: d.fone });
      const hoje = ymd(agoraBR());
      d.canc = r.sessoes.filter((s) => s.data >= hoje && ['agendado', 'confirmado'].includes(s.status));
      if (!d.canc.length) { c.etapa = 'menu'; const rm = d.remarcar; d.remarcar = false; return rm ? 'Você não tem consulta marcada para remarcar. Quer agendar uma nova? É só me dizer o dia. 🙂' : 'Você não tem consultas marcadas para cancelar. Mande *0* para o menu.'; }
      const acao = d.remarcar ? 'remarcar' : 'cancelar';
      if (d.canc.length === 1) return confirmaCancel(d.canc[0]);
      c.etapa = 'cancelar';
      return `Qual consulta você quer ${acao}?\n\n${lista(d.canc.map((s) => `${fmtData(s.data)} às ${s.hora}${s.proNome ? ' · ' + s.proNome : ''}`))}${RODAPE}`;
    } catch (e) { c.etapa = 'menu'; return `${e.message}\n\nMande *0* para o menu.`; }
  };
  const confirmaCancel = (s) => {
    d.cancId = s.id; c.etapa = 'cancelaConf';
    return d.remarcar
      ? `Para remarcar, eu cancelo a consulta de *${dataLonga(s.data)}* às ${s.hora}${s.proNome ? ' com ' + s.proNome : ''} e já te mostro os novos horários. Pode ser?\n\n*1* · Sim\n*2* · Não`
      : `Cancelar a consulta de *${dataLonga(s.data)}* às ${s.hora}${s.proNome ? ' com ' + s.proNome : ''}?\n\n*1* · Sim, cancelar\n*2* · Não`;
  };
  const presenca = async () => {
    c.etapa = 'menu';
    let achados = d.cpf ? [{ cpf: d.cpf, nome: d.nome }] : [];
    try { if (!achados.length && d.fone) achados = await rpc('bot_pacientes_por_tel', { s: SECRET, p_tel: d.fone }); } catch {}
    const hoje = ymd(agoraBR()), lim = new Date(agoraBR()); lim.setDate(lim.getDate() + 3);
    for (const a of achados) {
      try {
        const r = await rpc('minhas_sessoes', { p_cpf: a.cpf, p_tel: d.fone });
        const s = r.sessoes.filter((x) => x.data >= hoje && x.data <= ymd(lim) && ['agendado', 'confirmado'].includes(x.status))[0];
        if (s) {
          rpc('bot_avisar_dona', { s: SECRET, texto: `👍 *Presença confirmada*\n${r.pac.nome} · ${dataLonga(s.data)} às ${s.hora}${s.proNome ? ' · ' + s.proNome : ''}` }).catch(() => {});
          return `Obrigado, ${r.pac.nome.split(' ')[0]}! 💜 Presença confirmada para *${dataLonga(s.data)}* às *${s.hora}*${s.proNome ? ' com ' + s.proNome : ''}. Te esperamos!`;
        }
      } catch {}
    }
    return `Obrigado! 💜 Não encontrei consulta sua nos próximos dias. Quer *ver suas consultas* ou *marcar* uma? É só me dizer.`;
  };
  const precos = async () => {
    if (!d.cfg) await carregaCfg();
    const pros = (d.cfg.profs || []).filter((p) => p.ativo !== false && (p.servicos || []).length);
    const svcs = (d.cfg.servicos || []).filter((s) => s.ativo !== false);
    const linhas = pros.map((p) => `🩺 *${p.nome}*${p.esp ? ' — ' + p.esp : ''}\n${svcs.filter((s) => p.servicos.includes(s.id)).map((s) => { const x = svcPro(s, p); return `• ${x.nome}: ${brl(x.preco)} (${x.min} min)`; }).join('\n')}`);
    return linhas.length ? `Nossos valores:\n\n${linhas.join('\n\n')}\n\nQuer agendar? É só me dizer com quem e o dia. 🙂` : 'Para saber os valores, mande *4* que a clínica te responde.';
  };
  const vaiPara = async (acao, pre = '') => {
    if (acao === 'agendar') { d.pref = {}; d.remarcar = false; capta(); return identifica('agendar'); }
    if (acao === 'minhas') return identifica('minhas');
    if (acao === 'cancelar' || acao === 'remarcar') { d.remarcar = acao === 'remarcar'; d.pref = {}; if (d.remarcar) capta(); return identifica('cancelar'); }
    if (acao === 'presenca') return presenca();
    if (acao === 'falar') {
      pausados.set(jid, Date.now() + 12 * 60 * 60 * 1000);
      conversas.delete(jid);
      rpc('bot_avisar_dona', { s: SECRET, texto: `💬 *Paciente quer falar com você*\n${d.nome || 'Contato'} · ${d.fone || jid.split('@')[0]}\n“${msg.slice(0, 200)}”\nResponda pelo WhatsApp da clínica.` }).catch(() => {});
      return `${pre || 'Certo! '}Avisei a clínica, que vai te responder por aqui assim que puder. 💜\n(Se quiser voltar ao atendimento automático, mande *menu*.)`;
    }
    c.etapa = 'menu';
    if (acao === 'valores') return precos();
    if (acao === 'endereco') return `O endereço e as informações da clínica estão no site: ${SITE}\nSe preferir, mande *4* que a clínica te responde por aqui.`;
    if (acao === 'obrigado') return 'Por nada! 💜 Se precisar de algo, é só mandar mensagem.';
    return MENU(d.nome);
  };
  // fora do esperado: se a pessoa pediu outra coisa, muda de assunto; senão explica de novo
  const desvio = (ajuda) => (it && it !== 'agendar' && it !== 'oi' ? vaiPara(it) : naoEntendi(ajuda));
  if (outraPessoa && c.etapa !== 'nome') { const prox = c.etapa === 'quem' || c.etapa === 'cpf' ? d.depois || 'agendar' : 'agendar'; d.cpf = null; d.nome = null; d.peloTel = false; d.existe = false; if (prox === 'agendar') { d.pref = {}; capta(); } c.etapa = 'cpf'; d.depois = prox; return `Tudo bem! Me diga o *CPF* da pessoa que vai ser atendida (só os números).${RODAPE}`; }

  try {
    switch (c.etapa) {
      case 'menu': {
        const n = { 1: 'agendar', 2: 'minhas', 3: 'cancelar', 4: 'falar' }[t];
        if (n) return vaiPara(n);
        if (it) return vaiPara(it);
        if (SIM.test(t)) return presenca(); // "sim" respondendo ao lembrete
        if (nova) return MENU(d.nome);
        c.erros = errosAntes + 1;
        if (c.erros >= 3) return vaiPara('falar', 'Parece que está difícil por aqui, desculpe! 😊 ');
        return `Desculpe, não entendi. 😅 Pode escrever com outras palavras (ex.: *quero marcar uma consulta*) ou mandar o número:\n\n*1* · Agendar\n*2* · Ver minhas consultas\n*3* · Cancelar\n*4* · Falar com uma pessoa da clínica`;
      }
      case 'quem': {
        let i = numeroOpcao(t, d.quem.length + 1); if (i < 0) i = qualOpcao(t, [...d.quem.map((a) => a.nome), 'outra pessoa']);
        if (i < 0) return desvio('Mande o número da pessoa da lista.');
        if (i === d.quem.length) return pedeCpf(d.depois);
        d.cpf = d.quem[i].cpf; d.nome = d.quem[i].nome; return seguir(d.depois);
      }
      case 'cpf': {
        if (R(t, '\\b(nao sei|nao lembro|nao tenho|esqueci|sem cpf|nao achei)')) return vaiPara('falar', 'Sem problema! 😊 ');
        const cpf = (msg.match(/\d[\d.\-\s]{9,16}\d/) || [''])[0].replace(/\D/g, '');
        if (cpf.length === 11 && cpfOk(cpf)) { d.cpf = cpf; return seguir(d.depois); }
        if (cpf.length >= 9) return naoEntendi('Esse CPF não está certo. Confira os 11 números e mande de novo.');
        if (it && it !== 'agendar') return vaiPara(it);
        return naoEntendi('Preciso do *CPF* (11 números) para continuar. Se não souber, mande *não sei* que a clínica te ajuda.');
      }
      case 'fone': {
        const f = foneBR(msg);
        if (f.length >= 10 && f.length <= 11) { d.fone = f; return seguir(d.depois); }
        return desvio('Não entendi o número. Mande com DDD, ex.: 11 98765-4321.');
      }
      case 'nome': {
        if (it && ['falar', 'cancelar', 'minhas', 'remarcar'].includes(it)) return vaiPara(it);
        const nome = msg.replace(/^(meu nome (e|é)|me chamo|sou (a|o)?|eu sou)\s+/i, '').replace(/[^\p{L}\s'.-]/gu, '').replace(/\s+/g, ' ').trim();
        if (nome.split(' ').filter(Boolean).length < 2) return `Mande seu nome e sobrenome, por favor.${RODAPE}`;
        d.nome = nome.slice(0, 80); return escolheServico();
      }
      case 'pro': {
        let i = numeroOpcao(t, d.pros.length); if (i < 0) i = ordinal(t, d.pros.length);
        if (i < 0) i = qualOpcao(t, d.pros.map((p) => `${p.nome} ${p.esp || ''}`));
        if (i < 0) { const svcs = (d.cfg.servicos || []).filter((s) => s.ativo !== false); const si = qualOpcao(t, svcs.map((s) => s.nome)); if (si >= 0) { const q = d.pros.filter((p) => p.servicos.includes(svcs[si].id)); if (q.length === 1) i = d.pros.indexOf(q[0]); } }
        if (i < 0) return desvio('Não achei esse profissional. Mande o número ou o nome de um da lista.');
        capta(); d.pro = d.pros[i]; return listaServicos();
      }
      case 'servico': {
        let i = numeroOpcao(t, d.servicos.length); if (i < 0) i = ordinal(t, d.servicos.length);
        if (i < 0) i = qualOpcao(t, d.servicos.map((s) => s.nome));
        if (i < 0) return desvio('Não achei esse atendimento. Mande o número ou o nome de um da lista.');
        capta(); d.servico = d.servicos[i]; return perguntaMod(`${d.servico.nome}, ótimo! `);
      }
      case 'mod': {
        const m = t === '1' ? 'presencial' : t === '2' ? 'online' : modCitada(t);
        if (!m) return desvio('Mande *1* para presencial ou *2* para online.');
        capta(); d.mod = m; if (d.pref) delete d.pref.mod; return escolheDia();
      }
      case 'rapido': {
        let i = numeroOpcao(t, d.rapidos.length + 1); if (i < 0) i = ordinal(t, d.rapidos.length);
        if (i < 0 && (SIM.test(t) || R(t, '\\b(qualquer|tanto faz|o primeiro|esse mesmo|pode ser o primeiro)'))) i = 0;
        if (i === d.rapidos.length || R(t, '\\b(outro|outros) (dia|dias)|\\bver (outros|mais)')) return escolheDia();
        if (i < 0) { const dc = dataCitada(t), hc = horaCitada(t); if (dc || hc) { capta(); return escolheDia(); } return desvio('Mande o número do horário que prefere.'); }
        d.data = d.rapidos[i].data; d.hora = d.rapidos[i].hora; return resumo();
      }
      case 'dia': {
        if (URGENTE.test(t)) return proximos();
        let i = numeroOpcao(t, d.dias.length); if (i < 0) i = ordinal(t, d.dias.length);
        if (i >= 0) { capta(); delete d.pref.data; return mostraHoras(d.dias[i]); }
        const dc = dataCitada(t), hc = horaCitada(t);
        if (dc) { capta(); return escolheDia(); }
        if (hc) { capta(); return escolheDia(`Certo, ${hc.min != null ? `${pad(Math.floor(hc.min / 60))}:${pad(hc.min % 60)}` : hc.per[0] < 720 ? 'de manhã' : hc.per[0] < 1080 ? 'à tarde' : 'à noite'}. `); }
        if (R(t, '\\b(qualquer|tanto faz|o (mais )?proximo|mais cedo|primeiro (dia|livre|disponivel))') || (SIM.test(t) && d.dias.length === 1)) return mostraHoras(d.dias[0]);
        return desvio('Não entendi o dia. Mande o número da lista ou escreva, ex.: amanhã, sexta, dia 20.');
      }
      case 'hora': {
        if (R(t, '\\b(outro|outra) (dia|data)|\\bmudar (o )?dia')) { capta(); return escolheDia(); }
        if (URGENTE.test(t)) return proximos();
        const dc = dataCitada(t);
        if (dc) { capta(); return escolheDia(); }
        const hc = horaCitada(t);
        let h = null;
        if (hc && hc.min != null && !hc.depois && !hc.antes) { const x = `${pad(Math.floor(hc.min / 60))}:${pad(hc.min % 60)}`; const todas = livres(d.cfg, d.ocup, d.data, d.servico.min, d.pro); if (todas.includes(x)) h = x; else { d.pref = d.pref || {}; d.pref.hora = hc; return mostraHoras(d.data); } }
        if (!h) { let i = numeroOpcao(t, d.horas.length); if (i < 0) i = ordinal(t, d.horas.length); if (i >= 0) h = d.horas[i]; }
        if (!h && /^\d{1,2}$/.test(t) && d.horas.includes(`${pad(+t)}:00`)) h = `${pad(+t)}:00`;
        if (!h && (R(t, '\\b(qualquer|tanto faz|o (mais )?cedo|o primeiro)') || (SIM.test(t) && d.horas.length === 1))) h = d.horas[0];
        if (!h && hc) { d.pref = d.pref || {}; d.pref.hora = hc; return mostraHoras(d.data); }
        if (!h) return desvio('Não entendi o horário. Mande o número da lista ou o horário, ex.: 14h.');
        d.hora = h; return resumo();
      }
      case 'confirma': {
        const op = numeroOpcao(t, 2);
        if (op === 1 || NAO.test(t) || R(t, '\\b(outro|outra) (dia|data|horario|hora)')) { await carregaCfg(); return escolheDia(); }
        if (op !== 0 && !SIM.test(t)) return it && it !== 'agendar' ? vaiPara(it) : naoEntendi('Mande *1* (ou *sim*) para confirmar, ou *2* para escolher outro horário.');
        try {
          await rpc('agendar', { p: { cpf: d.cpf, tel: d.fone, nome: d.nome, pro: d.pro.id, servico: d.servico.id, mod: d.mod, data: d.data, hora: d.hora, obs: 'Agendado pelo WhatsApp' } });
          c.etapa = 'menu'; d.existe = true; d.pref = {};
          return `✅ *Consulta reservada!* Em instantes chega aqui o resumo. Quando a clínica confirmar, você recebe outra mensagem.`;
        } catch (e) {
          await carregaCfg();
          return escolheDia(`${e.message}\n\n`);
        }
      }
      case 'cancelar': {
        let i = numeroOpcao(t, d.canc.length); if (i < 0) i = ordinal(t, d.canc.length);
        if (i < 0) { const dc = dataCitada(t); if (dc) { const q = d.canc.filter((s) => dc.datas.includes(s.data)); if (q.length === 1) i = d.canc.indexOf(q[0]); } }
        if (i < 0) i = qualOpcao(t, d.canc.map((s) => s.proNome || ''));
        if (i < 0) return desvio('Mande o número da consulta (ou o dia dela).');
        return confirmaCancel(d.canc[i]);
      }
      case 'cancelaConf':
        if (!SIM.test(t) && !R(t, '\\b(cancel|pode cancelar|remarc)')) { c.etapa = 'menu'; d.remarcar = false; return 'Tudo bem, a consulta continua marcada. 💜 Mande *0* para o menu.'; }
        await rpc('bot_cancelar', { s: SECRET, p_cpf: d.cpf, p_tel: d.fone, p_id: d.cancId });
        c.etapa = 'menu';
        if (d.remarcar) { d.remarcar = false; capta(); return iniciaAgenda().then((r) => `Pronto, a consulta antiga foi cancelada. Agora vamos escolher o novo horário:\n\n${r}`); }
        return 'Consulta cancelada e horário liberado. Quando quiser, é só me dizer que quer agendar de novo. 🌸';
      default:
        c.etapa = 'menu'; return MENU(d.nome);
    }
  } catch (e) {
    console.error('conversa', e.message);
    c.etapa = 'menu';
    return 'Tive um probleminha agora. 😔 Tente de novo em instantes ou mande *4* para falar com a clínica.';
  }
}

/* ---------------- WhatsApp ---------------- */
let sock = null, conectado = false, ultimoQR = '';
const numero = (s) => String(s || '').replace(/\D/g, '');
// número brasileiro sem o 55 e com o 9 do celular, para bater com o cadastro
const foneBR = (s) => { let f = numero(s); if (f.startsWith('55') && f.length >= 12) f = f.slice(2); if (f.length === 10 && /[6-9]/.test(f[2])) f = f.slice(0, 2) + '9' + f.slice(2); return f; };

async function conectar() {
  const { state, saveCreds } = await authNoBanco();
  await lerContatos();
  let version; try { ({ version } = await fetchLatestBaileysVersion()); } catch {}
  sock = makeWASocket({
    version, logger, auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    browser: ['Clínica Revita', 'Chrome', '1.0'], markOnlineOnConnect: false, syncFullHistory: false,
  });
  sock.ev.on('creds.update', saveCreds);
  // nomes dos contatos (salvo na agenda do celular ou o nome do perfil) para a lista de "não responder"
  const guardaContatos = (lista) => {
    let mudou = false;
    for (const c of lista || []) {
      const nome = c.name || c.verifiedName || c.notify;
      if (!nome) continue;
      for (const id of [c.id, c.lid, c.phoneNumber].filter(Boolean)) {
        if (CONTATOS[id] !== nome) { CONTATOS[id] = nome; mudou = true; }
      }
    }
    if (mudou) gravarContatos();
  };
  sock.ev.on('contacts.upsert', guardaContatos);
  sock.ev.on('contacts.update', guardaContatos);
  sock.ev.on('messaging-history.set', ({ contacts }) => guardaContatos(contacts));
  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) { ultimoQR = await QRCode.toDataURL(qr); estado({ status: 'qr', qr: ultimoQR }); }
    if (connection === 'open') {
      conectado = true; ultimoQR = '';
      estado({ status: 'conectado', qr: '', numero: numero((sock.user && sock.user.id || '').split(':')[0]) });
      console.log('WhatsApp conectado');
    }
    if (connection === 'close') {
      conectado = false;
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output && lastDisconnect.error.output.statusCode;
      if (code === DisconnectReason.loggedOut) {
        estado({ status: 'desconectado', qr: '', numero: '' });
        await rpc('bot_auth_limpar', { s: SECRET }).catch(() => {});
      } else estado({ status: 'reconectando' });
      setTimeout(conectar, 3000);
    }
  });
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      try {
        const jid = m.key.remoteJid || '';
        if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter')) continue;
        if (m.key.fromMe) { // a psicóloga respondeu pelo celular: o robô dá espaço para ela
          const t = m.message?.conversation || m.message?.extendedTextMessage?.text || '';
          if (t && !enviadosPeloRobo.has(m.key.id)) pausados.set(jid, Date.now() + 12 * 60 * 60 * 1000);
          continue;
        }
        if (!BOT.ligado) continue;
        const texto = m.message?.conversation || m.message?.extendedTextMessage?.text || m.message?.buttonsResponseMessage?.selectedDisplayText || '';
        let fone = foneBR(jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0] : (m.key.senderPn || m.key.remoteJidAlt || '').split('@')[0]);
        if (fone && DONA && fone.endsWith(numero(DONA).slice(-8))) continue;
        if (ignorado(fone, [jid, m.key.senderPn, m.key.remoteJidAlt], m.pushName)) continue;
        const ate = pausados.get(jid);
        if (ate && Date.now() < ate) {
          if (texto.trim().toLowerCase() !== 'menu') continue;
          pausados.delete(jid);
        }
        if (!texto && m.message?.audioMessage && AUDIO_KEY) { // áudio: transcreve, responde e mostra o que entendeu
          const ouvido = await transcrever(m).catch((e) => { console.error('audio', e.message); return ''; });
          if (ouvido) {
            const resp = await responder(sock, jid, fone, ouvido);
            if (resp) await enviar(jid, `🎧 _Entendi:_ “${ouvido.length > 300 ? ouvido.slice(0, 300) + '…' : ouvido}”\n\n${resp}`);
            continue;
          }
        }
        if (!texto) { await enviar(jid, midia(m, jid, fone)); continue; }
        const resp = await responder(sock, jid, fone, texto);
        if (resp) await enviar(jid, resp);
      } catch (e) { console.error('msg', e.message); }
    }
  });
}

/* ---------------- Lista de "não responder": por número ou pelo nome do contato ---------------- */
let CONTATOS = {}, gravandoContatos = null;
const semAcento = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
function gravarContatos() {
  clearTimeout(gravandoContatos);
  gravandoContatos = setTimeout(() => rpc('bot_auth_gravar', { s: SECRET, itens: { contatos: JSON.stringify(CONTATOS) } }).catch(() => {}), 5000);
}
async function lerContatos() {
  try { const v = await rpc('bot_auth_ler', { s: SECRET, p_k: 'contatos' }); if (v) CONTATOS = JSON.parse(v) || {}; } catch {}
}
function ignorado(fone, ids, pushName) {
  const lista = BOT.ignorar || [];
  if (!lista.length) return false;
  const nomes = [pushName, ...ids.filter(Boolean).map((i) => CONTATOS[i])].map(semAcento).filter(Boolean);
  return lista.some((n) => {
    const t = String(n || '').trim();
    if (!t) return false;
    if (!/[a-zà-ú]/i.test(t)) return numero(t).length >= 8 && !!fone && fone.endsWith(numero(t).slice(-8));
    const q = semAcento(t);
    return nomes.some((x) => (' ' + x + ' ').includes(' ' + q + ' '));
  });
}

/* ---------------- Ouvir áudios (Groq ou OpenAI, modelo Whisper) ---------------- */
async function transcrever(m) {
  const a = m.message.audioMessage;
  if (+a.seconds > 300) return ''; // áudio muito longo: a clínica escuta
  const buf = await downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
  const groq = AUDIO_KEY.startsWith('gsk_');
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'audio/ogg' }), 'audio.ogg');
  fd.append('model', groq ? 'whisper-large-v3-turbo' : 'whisper-1');
  fd.append('language', 'pt');
  fd.append('temperature', '0');
  fd.append('prompt', 'Conversa com a Clínica Revita sobre consultas: marcar, agendar, cancelar, remarcar, horário, amanhã, CPF, doutor, doutora, presencial, online.');
  const url = groq ? 'https://api.groq.com/openai/v1/audio/transcriptions' : 'https://api.openai.com/v1/audio/transcriptions';
  const ctrl = new AbortController(); const tm = setTimeout(() => ctrl.abort(), 30000);
  try {
    const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${AUDIO_KEY}` }, body: fd, signal: ctrl.signal });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j.error && j.error.message) || `transcrição ${r.status}`);
    return String(j.text || '').replace(/\s+/g, ' ').trim();
  } finally { clearTimeout(tm); }
}

// áudio, foto, documento: o robô ainda não entende, então chama a clínica (no máximo 1 aviso a cada 30 min por pessoa)
const avisouMidia = new Map();
function midia(m, jid, fone) {
  const msg = m.message || {};
  const tipo = msg.audioMessage ? (msg.audioMessage.ptt ? 'um áudio' : 'um áudio') : msg.imageMessage ? 'uma foto' : msg.documentMessage || msg.documentWithCaptionMessage ? 'um documento' : msg.videoMessage ? 'um vídeo' : msg.stickerMessage ? 'figurinha' : msg.reactionMessage ? 'reação' : '';
  if (!tipo || tipo === 'figurinha' || tipo === 'reação') return 'Mande *menu* para ver as opções, ou escreva o que precisa (ex.: *quero marcar uma consulta*). 🙂';
  if (Date.now() - (avisouMidia.get(jid) || 0) > 30 * 60 * 1000) {
    avisouMidia.set(jid, Date.now());
    const c = conversas.get(jid);
    rpc('bot_avisar_dona', { s: SECRET, texto: `🎧 *Paciente mandou ${tipo}*\n${(c && c.d.nome) || m.pushName || 'Contato'} · ${fone || jid.split('@')[0]}\nAbra o WhatsApp da clínica para ver.` }).catch(() => {});
  }
  return tipo === 'um áudio'
    ? 'Recebi seu áudio! 🎧 Eu ainda não consigo ouvir áudios, então *avisei a clínica* para te ouvir e responder.\n\nSe preferir, pode *escrever* o que precisa, por exemplo: *quero marcar uma consulta*.'
    : `Recebi ${tipo}! Avisei a clínica para dar uma olhada. 💜\n\nSe quiser marcar, ver ou cancelar uma consulta, é só escrever.`;
}

const enviadosPeloRobo = new Set();
async function enviar(jid, text) {
  await sock.presenceSubscribe(jid).catch(() => {});
  await sock.sendPresenceUpdate('composing', jid).catch(() => {});
  await new Promise((r) => setTimeout(r, 700));
  const r = await sock.sendMessage(jid, { text });
  if (r && r.key) { enviadosPeloRobo.add(r.key.id); if (enviadosPeloRobo.size > 500) enviadosPeloRobo.clear(); }
}

/* ---------------- Fila de envio (confirmações, lembretes, avisos) ---------------- */
let rodando = false;
async function ciclo() {
  if (rodando) return; rodando = true;
  try {
    if (!conectado && !ultimoQR) { /* ainda conectando */ }
    if (!conectado) { rodando = false; return; } // a fila espera o WhatsApp conectar
    const r = await rpc('bot_puxar', { s: SECRET });
    BOT = r.bot || BOT; DONA = r.dona || ''; PSI = r.psi || 'a psicóloga'; AUDIO_KEY = r.audio_key || process.env.AUDIO_KEY || '';
    if (r.cmd === 'logout' && sock) {
      await sock.logout().catch(() => {});
      await rpc('bot_auth_limpar', { s: SECRET }).catch(() => {});
      estado({ status: 'desconectado', qr: '', numero: '' });
    }
    for (const item of r.fila || []) {
      try {
        const eu = numero((sock.user && sock.user.id || '').split(':')[0]);
        let jid;
        if (eu && numero(item.para).slice(-8) === eu.slice(-8)) jid = eu + '@s.whatsapp.net'; // aviso para o próprio número do robô
        else {
          const [res] = await sock.onWhatsApp(item.para);
          if (!res || !res.exists) throw new Error('número sem WhatsApp');
          jid = res.jid;
        }
        await enviar(jid, item.texto);
        await rpc('bot_ok', { s: SECRET, p_id: item.id, p_ok: true });
      } catch (e) {
        await rpc('bot_ok', { s: SECRET, p_id: item.id, p_ok: false, p_erro: e.message }).catch(() => {});
      }
    }
  } catch (e) { console.error('fila', e.message); }
  rodando = false;
}
setInterval(ciclo, 5000);
setInterval(() => estado({}), 60000);

/* ---------------- Servidor web (para o Render e para manter acordado) ---------------- */
const app = express();
app.get('/health', (_, res) => res.send('ok'));
app.get('/', (_, res) => res.send(`<meta name="viewport" content="width=device-width"><body style="font-family:system-ui;padding:24px">
<h2>Robô Clínica Revita</h2><p>Status: <b>${conectado ? 'conectado ✅' : ultimoQR ? 'aguardando leitura do QR' : 'desconectado'}</b></p>
<p>O QR code e as configurações ficam na Área da clínica do site, aba "Robô do WhatsApp".</p></body>`));
app.listen(PORT, () => console.log('servidor na porta', PORT));

if (!SB_URL || !SB_KEY || !SECRET) { console.error('Faltam SUPABASE_URL, SUPABASE_KEY ou BOT_SECRET'); }
else conectar().catch((e) => { console.error('falha ao conectar', e); setTimeout(conectar, 10000); });
