// Ouvir áudios: o robô manda o áudio para a NOSSA API de transcrição (pasta transcricao/,
// rodando num Space gratuito do Hugging Face) e recebe o texto. Sem serviço pago e sem limite de uso.
// Endereço e chave ficam no banco (config 'transcricao') e chegam pelo bot_puxar.
let CFG = { url: '', chave: '' };
let ultimoPing = 0;

function configurar(c) {
  if (c && typeof c === 'object') CFG = { url: String(c.url || '').replace(/\/+$/, ''), chave: String(c.chave || '') };
  // o Space gratuito dorme depois de 2 dias sem uso: um "oi" a cada 6 horas mantém ele acordado
  if (CFG.url && Date.now() - ultimoPing > 6 * 60 * 60 * 1000) {
    ultimoPing = Date.now();
    fetch(CFG.url + '/', { signal: AbortSignal.timeout(120000) }).catch(() => {});
  }
}
const ligado = () => !!(CFG.url && CFG.chave);

async function transcrever(buf) {
  if (!ligado()) return '';
  // se o servidor estiver acordando, pode levar até ~2 minutos
  const r = await fetch(CFG.url + '/transcrever', {
    method: 'POST',
    headers: { 'X-Chave': CFG.chave, 'Content-Type': 'application/octet-stream' },
    body: buf,
    signal: AbortSignal.timeout(150000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.detail || `transcrição ${r.status}`);
  return String(j.texto || '').replace(/\s+/g, ' ').trim();
}

module.exports = { transcrever, configurar, ligado };
