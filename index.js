// Robô de WhatsApp da Clínica Revita
// - Agendamento, consulta e cancelamento de sessões pela conversa
// - Envia as mensagens da fila (confirmações, lembretes, avisos para a dona)
// - Sessão do WhatsApp guardada no banco (não precisa escanear o QR de novo a cada reinício)
const express = require('express');
const QRCode = require('qrcode');
const pino = require('pino');
const {
  default: makeWASocket, DisconnectReason, initAuthCreds, BufferJSON, proto,
  makeCacheableSignalKeyStore, fetchLatestBaileysVersion,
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
let BOT = { ligado: true, ignorar: [] }, DONA = '', PSI = 'a psicóloga';
const MENU = (nome) => `Olá${nome ? ', ' + nome : ''}! 🌸 Aqui é o atendimento automático da *Clínica Revita*.

Responda com o *número* da opção:
*1* · Agendar uma consulta
*2* · Ver minhas consultas
*3* · Cancelar uma consulta
*4* · Falar com a clínica

Se preferir, agende pelo site: ${SITE}`;
const lista = (itens) => itens.map((x, i) => `*${i + 1}* · ${x}`).join('\n');
const RODAPE = '\n\n_Mande *0* para voltar ao menu._';

async function responder(sock, jid, fone, texto) {
  const msg = texto.trim();
  const low = msg.toLowerCase();
  let c = conversas.get(jid);
  if (!c || Date.now() - c.t > 30 * 60 * 1000 || ['0', 'menu', 'oi', 'olá', 'ola', 'inicio', 'início', 'voltar'].includes(low)) {
    c = { etapa: 'menu', d: { cpf: c && c.d.cpf, nome: c && c.d.nome, fone: (c && c.d.fone) || fone } };
    conversas.set(jid, c); c.t = Date.now();
    return MENU(c.d.nome);
  }
  c.t = Date.now();
  const d = c.d;
  const pedeCpf = (prox) => { c.etapa = 'cpf'; d.depois = prox; return `Para começar, me diga seu *CPF* (só os números).${RODAPE}`; };
  const pedeFone = (prox) => { c.etapa = 'fone'; d.depois = prox; return `Me diga seu *WhatsApp com DDD* (ex.: 11 98765-4321).${RODAPE}`; };
  const seguir = async (prox) => {
    if (!d.fone) return pedeFone(prox);
    if (prox === 'agendar') return iniciaAgenda();
    if (prox === 'minhas') return minhas();
    if (prox === 'cancelar') return listaCancelar();
    return MENU(d.nome);
  };

  const iniciaAgenda = async () => {
    const info = await rpc('paciente_info', { p_cpf: d.cpf });
    if (info && info.existe) { d.nome = info.nome; d.existe = true; return escolheServico(`Que bom te ver de novo, ${info.nome}! 💜\n\n`); }
    d.existe = false; c.etapa = 'nome';
    return `Primeira vez na Revita? Seja bem-vinda(o)! ✿\nQual é o seu *nome completo*?${RODAPE}`;
  };
  const escolheServico = async (pre = '') => {
    const st = await rpc('site_estado'); d.cfg = st.cfg; d.ocup = st.ocup || [];
    d.pros = (st.cfg.profs || []).filter((p) => p.ativo !== false && (p.servicos || []).length);
    if (!d.pros.length) { c.etapa = 'menu'; return 'No momento não há profissionais com agenda aberta. Mande *4* para falar com a clínica.'; }
    if (d.pros.length === 1) { d.pro = d.pros[0]; return listaServicos(pre); }
    c.etapa = 'pro';
    return `${pre}Com qual profissional você quer marcar?\n\n${lista(d.pros.map((p) => `${p.nome}${p.esp ? ' — ' + p.esp : ''}`))}${RODAPE}`;
  };
  const listaServicos = (pre = '') => {
    d.servicos = (d.cfg.servicos || []).filter((s) => s.ativo !== false && (d.pro.servicos || []).includes(s.id)).map((s) => svcPro(s, d.pro));
    if (d.servicos.length === 1) { d.servico = d.servicos[0]; c.etapa = 'mod'; return `${pre}Consulta de *${d.servico.nome}* com ${d.pro.nome}. Vai ser:\n\n*1* · Presencial (na clínica)\n*2* · Online (chamada de vídeo)${RODAPE}`; }
    c.etapa = 'servico';
    return `${pre}Qual atendimento com *${d.pro.nome}*?\n\n${lista(d.servicos.map((s) => `${s.nome} — ${s.min} min · ${brl(s.preco)}`))}${RODAPE}`;
  };
  const escolheDia = () => {
    const hoje = agoraBR(); hoje.setHours(0, 0, 0, 0);
    const dias = [];
    for (let i = 0; i < 30 && dias.length < 8; i++) {
      const x = new Date(hoje); x.setDate(x.getDate() + i); const k = ymd(x);
      if (livres(d.cfg, d.ocup, k, d.servico.min, d.pro).length) dias.push(k);
    }
    if (!dias.length) { c.etapa = 'menu'; return `Não encontrei horários livres com ${d.pro.nome} nos próximos 30 dias. 😔 Mande *1* para escolher outro profissional ou *4* para falar com a clínica.`; }
    d.dias = dias; c.etapa = 'dia';
    return `Qual dia fica melhor?\n\n${lista(dias.map(fmtData))}${RODAPE}`;
  };
  const minhas = async () => {
    try {
      const r = await rpc('minhas_sessoes', { p_cpf: d.cpf, p_tel: d.fone });
      const hoje = ymd(agoraBR());
      const prox = r.sessoes.filter((s) => s.data >= hoje && ['agendado', 'confirmado'].includes(s.status));
      c.etapa = 'menu';
      if (!prox.length) return `Você não tem consultas marcadas, ${r.pac.nome.split(' ')[0]}. Mande *1* para agendar.`;
      const nomeSvc = (id) => ((d.cfg || {}).servicos || []).find((s) => s.id === id)?.nome || 'Sessão';
      if (!d.cfg) { const st = await rpc('site_estado'); d.cfg = st.cfg; }
      return `Suas próximas consultas:\n\n${prox.map((s) => `📅 *${dataLonga(s.data)}* às ${s.hora}\n🩺 ${s.proNome || ''}\n${nomeSvc(s.servico)} · ${s.mod}\n${s.status === 'confirmado' ? '✅ Confirmada' : '⏳ Aguardando confirmação'}`).join('\n\n')}\n\nMande *3* para cancelar ou *0* para o menu.`;
    } catch (e) { c.etapa = 'menu'; return `${e.message}\n\nMande *0* para o menu.`; }
  };
  const listaCancelar = async () => {
    try {
      const r = await rpc('minhas_sessoes', { p_cpf: d.cpf, p_tel: d.fone });
      const hoje = ymd(agoraBR());
      d.canc = r.sessoes.filter((s) => s.data >= hoje && ['agendado', 'confirmado'].includes(s.status));
      if (!d.canc.length) { c.etapa = 'menu'; return 'Você não tem consultas marcadas para cancelar. Mande *0* para o menu.'; }
      c.etapa = 'cancelar';
      return `Qual consulta você quer cancelar?\n\n${lista(d.canc.map((s) => `${fmtData(s.data)} às ${s.hora}${s.proNome ? ' · ' + s.proNome : ''}`))}${RODAPE}`;
    } catch (e) { c.etapa = 'menu'; return `${e.message}\n\nMande *0* para o menu.`; }
  };

  try {
    switch (c.etapa) {
      case 'menu':
        if (low === '1') return d.cpf ? seguir('agendar') : pedeCpf('agendar');
        if (low === '2') return d.cpf ? seguir('minhas') : pedeCpf('minhas');
        if (low === '3') return d.cpf ? seguir('cancelar') : pedeCpf('cancelar');
        if (low === '4') {
          pausados.set(jid, Date.now() + 12 * 60 * 60 * 1000);
          conversas.delete(jid);
          rpc('bot_avisar_dona', { s: SECRET, texto: `💬 *Paciente quer falar com você*\n${d.nome || 'Contato'} · ${d.fone || jid.split('@')[0]}\nResponda pelo WhatsApp da clínica.` }).catch(() => {});
          return `Certo! Avisei a clínica, que vai te responder por aqui assim que puder. 💜\n(Se quiser voltar ao atendimento automático, mande *menu*.)`;
        }
        return MENU(d.nome);
      case 'cpf': {
        const cpf = msg.replace(/\D/g, '');
        if (!cpfOk(cpf)) return `CPF inválido. Confira os 11 números e mande de novo.${RODAPE}`;
        d.cpf = cpf; return seguir(d.depois);
      }
      case 'fone': {
        const f = foneBR(msg);
        if (f.length < 10 || f.length > 11) return `Não entendi o número. Mande com DDD, ex.: 11 98765-4321.${RODAPE}`;
        d.fone = f; return seguir(d.depois);
      }
      case 'nome':
        if (msg.split(/\s+/).filter(Boolean).length < 2) return `Mande seu nome e sobrenome, por favor.${RODAPE}`;
        d.nome = msg.replace(/\s+/g, ' ').slice(0, 80); return escolheServico();
      case 'pro': {
        const p = d.pros[+msg - 1]; if (!p) return `Mande só o número do profissional.${RODAPE}`;
        d.pro = p; return listaServicos();
      }
      case 'servico': {
        const s = d.servicos[+msg - 1]; if (!s) return `Mande só o número do atendimento.${RODAPE}`;
        d.servico = s; c.etapa = 'mod';
        return `${s.nome}, ótimo! Vai ser:\n\n*1* · Presencial (na clínica)\n*2* · Online (chamada de vídeo)${RODAPE}`;
      }
      case 'mod':
        if (!['1', '2'].includes(low)) return `Mande *1* para presencial ou *2* para online.${RODAPE}`;
        d.mod = low === '2' ? 'online' : 'presencial'; return escolheDia();
      case 'dia': {
        const k = d.dias[+msg - 1]; if (!k) return `Mande só o número do dia.${RODAPE}`;
        d.data = k; d.horas = livres(d.cfg, d.ocup, k, d.servico.min, d.pro); c.etapa = 'hora';
        return `Horários livres em *${dataLonga(k)}*:\n\n${lista(d.horas)}${RODAPE}`;
      }
      case 'hora': {
        const h = d.horas[+msg - 1]; if (!h) return `Mande só o número do horário.${RODAPE}`;
        d.hora = h; c.etapa = 'confirma';
        return `Confere os dados:\n\n👤 ${d.nome}\n🩺 ${d.pro.nome}${d.pro.esp ? ' · ' + d.pro.esp : ''}\n💜 ${d.servico.nome} · ${d.mod}\n📅 ${dataLonga(d.data)} às ${d.hora}\n💰 ${brl(d.servico.preco)}\n\n*1* · Confirmar agendamento\n*2* · Escolher outro horário`;
      }
      case 'confirma':
        if (low === '2') { const st = await rpc('site_estado'); d.ocup = st.ocup || []; return escolheDia(); }
        if (low !== '1') return 'Mande *1* para confirmar ou *2* para escolher outro horário.';
        try {
          await rpc('agendar', { p: { cpf: d.cpf, tel: d.fone, nome: d.nome, pro: d.pro.id, servico: d.servico.id, mod: d.mod, data: d.data, hora: d.hora, obs: 'Agendado pelo WhatsApp' } });
          c.etapa = 'menu'; d.existe = true;
          return `✅ *Consulta reservada!* Em instantes chega aqui o resumo. Quando a clínica confirmar, você recebe outra mensagem.`;
        } catch (e) {
          const st = await rpc('site_estado'); d.ocup = st.ocup || [];
          return `${e.message}\n\n${escolheDia()}`;
        }
      case 'cancelar': {
        const s = d.canc[+msg - 1]; if (!s) return `Mande só o número da consulta.${RODAPE}`;
        d.cancId = s.id; c.etapa = 'cancelaConf';
        return `Cancelar a consulta de *${dataLonga(s.data)}* às ${s.hora}?\n\n*1* · Sim, cancelar\n*2* · Não`;
      }
      case 'cancelaConf':
        if (low !== '1') { c.etapa = 'menu'; return 'Tudo bem, a consulta continua marcada. 💜 Mande *0* para o menu.'; }
        await rpc('bot_cancelar', { s: SECRET, p_cpf: d.cpf, p_tel: d.fone, p_id: d.cancId });
        c.etapa = 'menu';
        return 'Consulta cancelada e horário liberado. Quando quiser, é só mandar *1* para agendar de novo. 🌸';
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
  let version; try { ({ version } = await fetchLatestBaileysVersion()); } catch {}
  sock = makeWASocket({
    version, logger, auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    browser: ['Clínica Revita', 'Chrome', '1.0'], markOnlineOnConnect: false, syncFullHistory: false,
  });
  sock.ev.on('creds.update', saveCreds);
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
        if ((BOT.ignorar || []).some((n) => numero(n) && fone && fone.endsWith(numero(n).slice(-8)))) continue;
        const ate = pausados.get(jid);
        if (ate && Date.now() < ate) {
          if (texto.trim().toLowerCase() !== 'menu') continue;
          pausados.delete(jid);
        }
        if (!texto) { await enviar(jid, 'Por aqui eu só entendo mensagens de texto. 🙂 Mande *menu* para ver as opções.'); continue; }
        const resp = await responder(sock, jid, fone, texto);
        if (resp) await enviar(jid, resp);
      } catch (e) { console.error('msg', e.message); }
    }
  });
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
    BOT = r.bot || BOT; DONA = r.dona || ''; PSI = r.psi || 'a psicóloga';
    if (r.cmd === 'logout' && sock) {
      await sock.logout().catch(() => {});
      await rpc('bot_auth_limpar', { s: SECRET }).catch(() => {});
      estado({ status: 'desconectado', qr: '', numero: '' });
    }
    for (const item of r.fila || []) {
      try {
        const [res] = await sock.onWhatsApp(item.para);
        if (!res || !res.exists) throw new Error('número sem WhatsApp');
        await enviar(res.jid, item.texto);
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
