// Painel do Jarvis — versão externa com senha (pro João abrir no celular do pai).
// Sem dependências: só Node. Dados-semente em seed.json; estado vivo em state.json
// (no Render free o disco é efêmero: restart volta pra semente — o Jarvis relê a fila
// com frequência e pode regravar dados via /api/dados).
//
// Variáveis de ambiente:
//   PORT            porta (Render injeta)
//   PAINEL_SENHA    senha do painel (opcional: se não definir, o primeiro acesso
//                   cria a senha e guarda o hash em state.json)
//   JARVIS_TOKEN    token secreto pra fila do Jarvis (/api/fila, /api/dados)
//   SESSION_SECRET  segredo do cookie de sessão (opcional)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = __dirname;
const STATE_FILE = path.join(DIR, 'state.json');
const SEED = JSON.parse(fs.readFileSync(path.join(DIR, 'seed.json'), 'utf8'));
const PAGE = fs.readFileSync(path.join(DIR, 'public', 'index.html'), 'utf8');
const PORT = process.env.PORT || 3000;
const JARVIS_TOKEN = process.env.JARVIS_TOKEN || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

// ---------- estado ----------
function estadoInicial() {
  const s = JSON.parse(JSON.stringify(SEED));
  s.senhaHash = null;
  s.fila = []; // ordens do chat + decisões de aprovação esperando o Jarvis
  s.notificacoes = (s.aprovacoes || [])
    .filter(a => a.status === 'pendente')
    .map(a => ({ aba: 'inicio', texto: 'Aprovação esperando: ' + a.titulo, ts: a.criadoEm, visto: false }));
  return s;
}
let state;
try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
catch { state = estadoInicial(); salvar(); }
function salvar() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1)); } catch (e) { console.error('salvar:', e.message); }
}
function notificar(aba, texto) {
  state.notificacoes.push({ aba, texto, ts: new Date().toISOString(), visto: false });
  if (state.notificacoes.length > 200) state.notificacoes = state.notificacoes.slice(-200);
}

// ---------- senha / sessão ----------
function hashSenha(senha, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(senha), salt, 64).toString('hex');
  return salt + ':' + h;
}
function senhaConfere(senha) {
  if (process.env.PAINEL_SENHA) {
    const a = Buffer.from(String(senha)), b = Buffer.from(process.env.PAINEL_SENHA);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  if (!state.senhaHash) return false;
  const [salt] = state.senhaHash.split(':');
  return crypto.timingSafeEqual(Buffer.from(hashSenha(senha, salt)), Buffer.from(state.senhaHash));
}
function precisaCriarSenha() { return !process.env.PAINEL_SENHA && !state.senhaHash; }
function tokenSessao() {
  const exp = Date.now() + 30 * 24 * 3600 * 1000;
  const corpo = String(exp);
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(corpo).digest('hex');
  return corpo + '.' + sig;
}
function sessaoValida(req) {
  const m = /(?:^|;\s*)painel_sessao=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  const [corpo, sig] = decodeURIComponent(m[1]).split('.');
  if (!corpo || !sig || Number(corpo) < Date.now()) return false;
  const esperado = crypto.createHmac('sha256', SESSION_SECRET).update(corpo).digest('hex');
  return sig.length === esperado.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(esperado));
}
const tentativas = new Map(); // ip -> {n, ate}
function loginBloqueado(ip) {
  const t = tentativas.get(ip);
  return t && t.ate > Date.now();
}
function registrarFalha(ip) {
  const t = tentativas.get(ip) || { n: 0, ate: 0 };
  t.n += 1;
  if (t.n >= 5) { t.ate = Date.now() + 10 * 60 * 1000; t.n = 0; }
  tentativas.set(ip, t);
}

// ---------- helpers ----------
function json(res, code, obj, headers) {
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {}));
  res.end(JSON.stringify(obj));
}
function lerCorpo(req) {
  return new Promise(resolve => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function tokenJarvisOk(req) {
  if (!JARVIS_TOKEN) return false;
  const t = req.headers['x-jarvis-token'] || '';
  return t.length === JARVIS_TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(JARVIS_TOKEN));
}
function badges() {
  const b = {};
  for (const n of state.notificacoes) if (!n.visto) b[n.aba] = (b[n.aba] || 0) + 1;
  return b;
}
function visaoPainel() {
  const { senhaHash, fila, ...resto } = state;
  return Object.assign({}, resto, { badges: badges() });
}

// ---------- servidor ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const rota = url.pathname;
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  if (rota === '/health') return json(res, 200, { ok: true, servico: 'painel-do-jarvis' });
  if (rota === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(PAGE);
  }

  // --- fila do Jarvis (token) ---
  if (rota === '/api/fila' && req.method === 'GET') {
    if (!tokenJarvisOk(req)) return json(res, 401, { erro: 'token inválido' });
    return json(res, 200, { pendentes: state.fila.filter(f => f.status === 'pendente'), total: state.fila.length });
  }
  const mExec = /^\/api\/fila\/([\w-]+)\/executado$/.exec(rota);
  if (mExec && req.method === 'POST') {
    if (!tokenJarvisOk(req)) return json(res, 401, { erro: 'token inválido' });
    const corpo = await lerCorpo(req);
    const item = state.fila.find(f => f.id === mExec[1]);
    if (!item) return json(res, 404, { erro: 'item não encontrado' });
    item.status = 'executado';
    item.executadoEm = new Date().toISOString();
    if (corpo.resposta) {
      state.mensagens.push({ de: 'jarvis', texto: String(corpo.resposta), ts: item.executadoEm });
      notificar('conversar', 'Jarvis respondeu no chat');
    }
    salvar();
    return json(res, 200, { ok: true, item });
  }
  if (rota === '/api/dados' && req.method === 'POST') {
    // Jarvis atualiza seções do painel (videos, leads, financeiro, aprovacoes, rodando, filaVideos)
    if (!tokenJarvisOk(req)) return json(res, 401, { erro: 'token inválido' });
    const corpo = await lerCorpo(req);
    const abaDe = { videos: 'videos', filaVideos: 'videos', leads: 'leads', financeiro: 'financeiro', aprovacoes: 'inicio', rodando: 'inicio' };
    for (const chave of Object.keys(abaDe)) {
      if (corpo[chave] !== undefined) {
        if (chave === 'financeiro' && corpo.financeiro && !corpo.financeiro.pix) {
          corpo.financeiro.pix = state.financeiro.pix; // nunca apaga o Pix cadastrado
        }
        state[chave] = corpo[chave];
        notificar(abaDe[chave], corpo.aviso || ('Atualização em ' + chave));
      }
    }
    if (corpo.mensagem) {
      state.mensagens.push({ de: 'jarvis', texto: String(corpo.mensagem), ts: new Date().toISOString() });
      notificar('conversar', 'Jarvis mandou mensagem');
    }
    state.atualizadoEm = new Date().toISOString();
    salvar();
    return json(res, 200, { ok: true, atualizadoEm: state.atualizadoEm });
  }

  // --- login / setup ---
  if (rota === '/api/estado-login') return json(res, 200, { precisaCriarSenha: precisaCriarSenha(), logado: sessaoValida(req) });
  if (rota === '/api/setup' && req.method === 'POST') {
    if (!precisaCriarSenha()) return json(res, 403, { erro: 'senha já criada' });
    const { senha } = await lerCorpo(req);
    if (!senha || String(senha).length < 4) return json(res, 400, { erro: 'senha curta demais (mínimo 4)' });
    state.senhaHash = hashSenha(senha);
    salvar();
    return json(res, 200, { ok: true }, { 'Set-Cookie': cookieSessao() });
  }
  if (rota === '/api/login' && req.method === 'POST') {
    if (loginBloqueado(ip)) return json(res, 429, { erro: 'muitas tentativas — espera 10 minutos' });
    const { senha } = await lerCorpo(req);
    if (!senhaConfere(senha || '')) { registrarFalha(ip); return json(res, 401, { erro: 'senha errada' }); }
    tentativas.delete(ip);
    return json(res, 200, { ok: true }, { 'Set-Cookie': cookieSessao() });
  }
  if (rota === '/api/logout' && req.method === 'POST') {
    return json(res, 200, { ok: true }, { 'Set-Cookie': 'painel_sessao=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax' });
  }

  // --- daqui pra baixo: só logado ---
  if (!sessaoValida(req)) return json(res, 401, { erro: 'não logado' });

  if (rota === '/api/painel' && req.method === 'GET') return json(res, 200, visaoPainel());

  if (rota === '/api/aba-vista' && req.method === 'POST') {
    const { aba } = await lerCorpo(req);
    for (const n of state.notificacoes) if (n.aba === aba) n.visto = true;
    salvar();
    return json(res, 200, { ok: true, badges: badges() });
  }
  if (rota === '/api/ordem' && req.method === 'POST') {
    const { texto } = await lerCorpo(req);
    if (!texto || !String(texto).trim()) return json(res, 400, { erro: 'ordem vazia' });
    const item = { id: 'ordem-' + Date.now().toString(36), tipo: 'ordem', texto: String(texto).trim(), status: 'pendente', ts: new Date().toISOString() };
    state.fila.push(item);
    state.mensagens.push({ de: 'joao', texto: item.texto, ts: item.ts });
    salvar();
    return json(res, 200, { ok: true, item });
  }
  if (rota === '/api/aprovar' && req.method === 'POST') {
    const { id, decisao } = await lerCorpo(req);
    const ap = (state.aprovacoes || []).find(a => a.id === id);
    if (!ap) return json(res, 404, { erro: 'aprovação não encontrada' });
    if (ap.status !== 'pendente') return json(res, 409, { erro: 'já decidida: ' + ap.status });
    ap.status = decisao === 'aprovado' ? 'aprovado' : 'recusado';
    ap.decididoEm = new Date().toISOString();
    const item = { id: 'decisao-' + Date.now().toString(36), tipo: 'decisao', aprovacaoId: ap.id, titulo: ap.titulo, decisao: ap.status, itens: ap.itens, status: 'pendente', ts: ap.decididoEm };
    state.fila.push(item);
    state.mensagens.push({ de: 'joao', texto: (ap.status === 'aprovado' ? '✅ Aprovei: ' : '🚫 Recusei: ') + ap.titulo, ts: ap.decididoEm });
    salvar();
    return json(res, 200, { ok: true, aprovacao: ap });
  }
  if (rota === '/api/pix' && req.method === 'POST') {
    const { chave, nome, banco } = await lerCorpo(req);
    state.financeiro.pix = { chave: String(chave || '').trim(), nome: String(nome || '').trim(), banco: String(banco || '').trim() };
    salvar();
    return json(res, 200, { ok: true, pix: state.financeiro.pix });
  }
  if (rota === '/api/financeiro' && req.method === 'POST') {
    const { descricao, valor, tipo } = await lerCorpo(req);
    const v = Number(valor);
    if (!descricao || !isFinite(v)) return json(res, 400, { erro: 'descrição e valor obrigatórios' });
    const entrada = { data: new Date().toISOString().slice(0, 10), descricao: String(descricao), valor: v, tipo: tipo || (v >= 0 ? 'venda' : 'saida') };
    state.financeiro.extrato.unshift(entrada);
    state.financeiro.saldo = Math.round((state.financeiro.saldo + v) * 100) / 100;
    if (entrada.tipo === 'venda') state.financeiro.vendasHoje = Math.round((state.financeiro.vendasHoje + v) * 100) / 100;
    salvar();
    return json(res, 200, { ok: true, financeiro: state.financeiro });
  }

  return json(res, 404, { erro: 'rota não encontrada' });
});
function cookieSessao() {
  const seguro = process.env.NODE_ENV === 'production' || process.env.RENDER ? '; Secure' : '';
  return 'painel_sessao=' + encodeURIComponent(tokenSessao()) + '; Path=/; Max-Age=' + (30 * 24 * 3600) + '; HttpOnly; SameSite=Lax' + seguro;
}
server.listen(PORT, () => console.log('Painel do Jarvis na porta ' + PORT));
