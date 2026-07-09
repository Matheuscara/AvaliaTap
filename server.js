/**
 * AvaliaTap — servidor de pedidos
 * Landing page + checkout Mercado Pago + fila de produção + gerador de QR + arte de impressão.
 *
 * Variáveis de ambiente (crie um arquivo .env ou exporte no terminal):
 *   MP_ACCESS_TOKEN  -> token de produção do Mercado Pago (https://www.mercadopago.com.br/developers)
 *   BASE_URL         -> URL pública do site (ex.: https://avaliatap.com.br). Em teste: http://localhost:3000
 *   ADMIN_PASS       -> senha do painel /admin
 *   PORT             -> porta (padrão 3000)
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const ADMIN_PASS = process.env.ADMIN_PASS || 'trocar-esta-senha';
const MP_TOKEN = process.env.MP_ACCESS_TOKEN || '';

// ---------- Mercado Pago (opcional em dev: sem token, cai no fallback WhatsApp) ----------
let mpPreference = null;
if (MP_TOKEN) {
  const { MercadoPagoConfig, Preference } = require('mercadopago');
  const mpClient = new MercadoPagoConfig({ accessToken: MP_TOKEN });
  mpPreference = new Preference(mpClient);
}

// ---------- "Banco de dados" em JSON (simples e suficiente pro MVP) ----------
// Em produção (Railway), configure DATA_DIR=/data com um Volume montado — assim os pedidos sobrevivem aos deploys.
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DB_FILE = path.join(DATA_DIR, 'orders.json');
function loadOrders() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { return []; }
}
function saveOrders(orders) {
  fs.writeFileSync(DB_FILE, JSON.stringify(orders, null, 2));
}

const KITS = {
  solo:     { titulo: 'AvaliaTap - Placa Solo',   preco: 89.00 },
  duplo:    { titulo: 'AvaliaTap - Kit Duplo',    preco: 149.00 },
  delivery: { titulo: 'AvaliaTap - Kit Delivery', preco: 119.00 },
};

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Checkout: cria pedido + preferência de pagamento ----------
app.post('/api/checkout', async (req, res) => {
  const { kit, empresa, nome, whatsapp, endereco, obs } = req.body || {};
  if (!KITS[kit] || !empresa || !nome || !whatsapp || !endereco) {
    return res.status(400).json({ error: 'Dados incompletos' });
  }
  if (!mpPreference) return res.status(503).json({ error: 'Pagamento indisponível (MP_ACCESS_TOKEN não configurado)' });

  const id = crypto.randomUUID().slice(0, 8);
  const pedido = {
    id, kit, empresa, nome, whatsapp, endereco, obs: obs || '',
    valor: KITS[kit].preco,
    status: 'aguardando_pagamento',   // -> pago -> produzido -> enviado
    reviewLink: '',                    // preenchido no admin (link g.page/r/.../review)
    criadoEm: new Date().toISOString(),
  };

  try {
    const pref = await mpPreference.create({ body: {
      items: [{ id: kit, title: KITS[kit].titulo, quantity: 1, currency_id: 'BRL', unit_price: KITS[kit].preco }],
      external_reference: id,
      notification_url: `${BASE_URL}/api/webhook`,
      back_urls: { success: `${BASE_URL}/?pago=1`, failure: `${BASE_URL}/?pago=0`, pending: `${BASE_URL}/?pago=pendente` },
      auto_return: 'approved',
    }});
    const orders = loadOrders();
    orders.push(pedido);
    saveOrders(orders);
    res.json({ init_point: pref.init_point, orderId: id });
  } catch (e) {
    console.error('Erro Mercado Pago:', e.message);
    res.status(502).json({ error: 'Falha ao criar pagamento' });
  }
});

// ---------- Webhook do Mercado Pago: marca pedido como pago ----------
app.post('/api/webhook', async (req, res) => {
  res.sendStatus(200); // responde rápido; MP reenvia se falhar
  try {
    const paymentId = (req.body && req.body.data && req.body.data.id) || req.query['data.id'];
    if (!paymentId || !MP_TOKEN) return;
    const r = await fetch('https://api.mercadopago.com/v1/payments/' + paymentId, {
      headers: { Authorization: 'Bearer ' + MP_TOKEN },
    });
    const pgto = await r.json();
    if (pgto.status === 'approved' && pgto.external_reference) {
      const orders = loadOrders();
      const o = orders.find(x => x.id === pgto.external_reference);
      if (o && o.status === 'aguardando_pagamento') {
        o.status = 'pago';
        o.pagoEm = new Date().toISOString();
        saveOrders(orders);
        console.log('Pedido ' + o.id + ' PAGO - ' + o.empresa + ' (' + o.kit + ')');
      }
    }
  } catch (e) { console.error('Webhook:', e.message); }
});

// ---------- Painel admin ----------
function auth(req, res, next) {
  if (req.query.pass === ADMIN_PASS || req.headers['x-admin-pass'] === ADMIN_PASS) return next();
  res.status(401).send('Acesso negado. Use /admin?pass=SUA_SENHA');
}

app.get('/admin', auth, (req, res) => {
  const orders = loadOrders().slice().reverse();
  const linhas = orders.map(o => `
    <tr>
      <td>${o.id}</td><td>${o.criadoEm.slice(0,10)}</td><td>${o.empresa}</td>
      <td>${o.nome}<br><small>${o.whatsapp}</small></td>
      <td>${o.kit} - R$ ${o.valor.toFixed(2)}</td>
      <td><b class="s-${o.status}">${o.status.replace('_',' ')}</b></td>
      <td>${o.reviewLink
        ? `<a href="/api/placa/${o.id}?pass=${req.query.pass}" target="_blank">Imprimir placa</a> | <a href="/api/qr/${o.id}?pass=${req.query.pass}" target="_blank">QR PNG</a>`
        : `<form method="post" action="/admin/link?pass=${req.query.pass}">
             <input type="hidden" name="id" value="${o.id}">
             <input name="link" placeholder="https://g.page/r/.../review" size="24" required>
             <button>Salvar</button></form>`}
      </td>
      <td>
        <form method="post" action="/admin/status?pass=${req.query.pass}">
          <input type="hidden" name="id" value="${o.id}">
          <select name="status">
            ${['aguardando_pagamento','pago','produzido','enviado'].map(s=>`<option ${s===o.status?'selected':''}>${s}</option>`).join('')}
          </select><button>OK</button>
        </form>
      </td>
    </tr>`).join('');
  res.send(`<!DOCTYPE html><html lang="pt-BR"><meta charset="utf8"><title>AvaliaTap Admin</title>
  <style>body{font-family:system-ui;margin:24px;background:#f7f9fc}table{border-collapse:collapse;width:100%;background:#fff}
  td,th{border:1px solid #dde;padding:8px;font-size:.88rem}th{background:#0f1724;color:#fff}
  .s-pago{color:#34A853}.s-aguardando_pagamento{color:#EA4335}.s-produzido{color:#4285F4}.s-enviado{color:#888}
  input,select,button{padding:4px}</style>
  <h1>Pedidos AvaliaTap (${orders.length})</h1>
  <p><a href="/api/placa/demo?pass=${req.query.pass}" target="_blank">Ver arte de impressão (demo)</a></p>
  <table><tr><th>ID</th><th>Data</th><th>Empresa</th><th>Cliente</th><th>Kit</th><th>Status</th><th>Link de avaliação / Impressão</th><th>Mudar status</th></tr>
  ${linhas || '<tr><td colspan=8>Nenhum pedido ainda.</td></tr>'}</table>
  <h2>Links curtos (redirect)</h2>
  <p>Grave na tag NFC e no QR o link curto <b>${BASE_URL}/r/nome-da-loja</b> — se o perfil do cliente mudar, voc&ecirc; corrige o destino aqui sem refazer a placa.</p>
  <p><b>Como pegar o link SEM depender do dono:</b> abra o
  <a href="https://developers.google.com/maps/documentation/places/web-service/place-id" target="_blank">Place ID Finder</a>,
  pesquise a loja e copie o Place ID (come&ccedil;a com <code>ChIJ</code>). Cole ele direto no campo abaixo — o sistema monta o link de avalia&ccedil;&atilde;o sozinho.</p>
  <form method="post" action="/admin/redirect?pass=${req.query.pass}">
    ${BASE_URL}/r/ <input name="slug" placeholder="padaria-pao-quente" required>
    &rarr; <input name="url" placeholder="ChIJ... (Place ID) ou https://g.page/r/.../review" size="45" required>
    <button>Salvar</button>
  </form>
  <table><tr><th>Link curto</th><th>Destino</th><th>A&ccedil;&otilde;es</th></tr>
  ${Object.entries(loadRedirects()).map(([s,u]) => `<tr><td>${BASE_URL}/r/${s}</td><td>${u}</td><td>
    <a href="/api/placa-loja/${s}?pass=${req.query.pass}" target="_blank"><b>&#128424; Imprimir placa A4</b></a> |
    <a href="/admin/redirect-del?slug=${s}&pass=${req.query.pass}" onclick="return confirm('Excluir ${s}?')">excluir</a>
  </td></tr>`).join('') || '<tr><td colspan=3>Nenhum ainda.</td></tr>'}</table></html>`);
});

// ---------- Links curtos: /r/nome-da-loja -> link de avaliação do Google ----------
const RED_FILE = path.join(DATA_DIR, 'redirects.json');
function loadRedirects() {
  try { return JSON.parse(fs.readFileSync(RED_FILE, 'utf8')); } catch { return {}; }
}

app.get('/r/:slug', (req, res) => {
  const destino = loadRedirects()[req.params.slug.toLowerCase()];
  if (destino) return res.redirect(302, destino);
  res.status(404).send('Link não encontrado.');
});

// Arte A4 direto de um link curto (sem precisar de pedido na fila)
app.get('/api/placa-loja/:slug', auth, async (req, res) => {
  const slug = req.params.slug.toLowerCase();
  const destino = loadRedirects()[slug];
  if (!destino) return res.status(404).send('Link curto não encontrado.');
  // Em localhost o QR aponta pro destino direto (link curto local não funcionaria no celular do cliente).
  // Depois do deploy com domínio, o QR passa a usar o link curto automaticamente.
  const link = BASE_URL.includes('localhost') ? destino : `${BASE_URL}/r/${slug}`;
  res.send(await htmlPlaca(link, slug));
});

app.get('/admin/redirect-del', auth, (req, res) => {
  const reds = loadRedirects();
  delete reds[String(req.query.slug || '').toLowerCase()];
  fs.writeFileSync(RED_FILE, JSON.stringify(reds, null, 2));
  res.redirect('/admin?pass=' + req.query.pass);
});

app.post('/admin/redirect', auth, express.urlencoded({ extended: true }), (req, res) => {
  const reds = loadRedirects();
  const slug = req.body.slug.trim().toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')  // remove acentos (pão -> pao)
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');  // troca resto por hífen único
  let url = req.body.url.trim();
  // Se colou só o Place ID (ChIJ...), monta o link de avaliação sozinho — sem depender do dono
  if (/^ChIJ[A-Za-z0-9_-]+$/.test(url)) {
    url = 'https://search.google.com/local/writereview?placeid=' + url;
  }
  reds[slug] = url;
  fs.writeFileSync(RED_FILE, JSON.stringify(reds, null, 2));
  res.redirect('/admin?pass=' + req.query.pass);
});

app.post('/admin/link', auth, express.urlencoded({ extended: true }), (req, res) => {
  const orders = loadOrders();
  const o = orders.find(x => x.id === req.body.id);
  if (o) { o.reviewLink = req.body.link.trim(); saveOrders(orders); }
  res.redirect('/admin?pass=' + req.query.pass);
});

app.post('/admin/status', auth, express.urlencoded({ extended: true }), (req, res) => {
  const orders = loadOrders();
  const o = orders.find(x => x.id === req.body.id);
  if (o) { o.status = req.body.status; saveOrders(orders); }
  res.redirect('/admin?pass=' + req.query.pass);
});

// ---------- Arte da placa pronta pra imprimir (A4: placa balcão + adesivos redondos) ----------
// Fluxo: imprimir em papel couché/foto 230g+, plastificar, colar tag NFC atrás + fita dupla-face.
async function htmlPlaca(reviewLink, empresa) {
  const qr = await QRCode.toDataURL(reviewLink, { width: 900, margin: 1, errorCorrectionLevel: 'H' });

  // Placa quadrada estilo clássico: topo azul com onda, G no círculo branco,
  // "avalie-nos no Google" + estrelas; embaixo "Aproxime o celular" (NFC) ou "Escaneie o QR code".
  const svgPlaca = (mm) => `
  <svg width="${mm}mm" height="${mm}mm" viewBox="0 0 400 400" xmlns="http://www.w3.org/2000/svg" font-family="Arial, Helvetica, sans-serif">
    <defs><clipPath id="borda"><rect x="2" y="2" width="396" height="396" rx="26"/></clipPath></defs>
    <rect x="2" y="2" width="396" height="396" rx="26" fill="#fdfdfb" stroke="#e2e5ea" stroke-width="2"/>
    <g clip-path="url(#borda)">
      <path d="M0,0 H400 V188 C330,184 280,220 200,218 C120,216 70,236 0,226 Z" fill="#cfe0f5"/>
      <path d="M0,0 H400 V174 C330,170 280,206 200,204 C120,202 70,222 0,212 Z" fill="#1e2d78"/>
    </g>
    <g fill="#FBBC04">
      ${[0,1,2,3,4].map(i => `<path transform="translate(${152 + i*24},46)" d="M0,-12 L3.5,-3.7 L11.4,-3.7 L5,1.4 L7.1,9.7 L0,4.8 L-7.1,9.7 L-5,1.4 L-11.4,-3.7 L-3.5,-3.7 Z"/>`).join('')}
    </g>
    <text x="200" y="100" text-anchor="middle" fill="#ffffff" font-size="22" font-weight="bold" letter-spacing="0.5">ADORAR&#205;AMOS RECEBER</text>
    <text x="200" y="132" text-anchor="middle" fill="#ffffff" font-size="22" font-weight="bold" letter-spacing="0.5">SUA AVALIA&#199;&#195;O NO GOOGLE!</text>
    <circle cx="200" cy="200" r="45" fill="#ffffff"/>
    <g transform="translate(170,170) scale(0.113)">
      <path fill="#4285F4" d="M533.5 278.4c0-18.5-1.5-37.1-4.7-55.3H272.1v104.8h147c-6.1 33.8-25.7 63.7-54.4 82.7v68h87.7c51.5-47.4 81.1-117.4 81.1-200.2z"/>
      <path fill="#34A853" d="M272.1 544.3c73.4 0 135.3-24.1 180.4-65.7l-87.7-68c-24.4 16.6-55.9 26-92.6 26-71 0-131.2-47.9-152.8-112.3H28.9v70.1c46.2 91.9 140.3 149.9 243.2 149.9z"/>
      <path fill="#FBBC04" d="M119.3 324.3c-11.4-33.8-11.4-70.4 0-104.2V150H28.9c-38.6 76.9-38.6 167.5 0 244.4l90.4-70.1z"/>
      <path fill="#EA4335" d="M272.1 107.7c38.8-.6 76.3 14 104.4 40.8l77.7-77.7C405 24.6 339.7-.8 272.1 0 169.2 0 75.1 58 28.9 150l90.4 70.1c21.5-64.5 81.8-112.4 152.8-112.4z"/>
    </g>
    <text x="200" y="272" text-anchor="middle" fill="#202124" font-size="18" font-weight="600">Toque para avaliar sua experi&#234;ncia</text>
    <text x="100" y="296" text-anchor="middle" fill="#5f6368" font-size="12" font-weight="bold" letter-spacing="1">APROXIME O CELULAR</text>
    <g stroke="#202124" stroke-width="5" fill="none" stroke-linecap="round">
      <path d="M86,316 a18,18 0 0 1 0,28"/>
      <path d="M75,309 a27,27 0 0 1 0,42"/>
      <path d="M64,302 a36,36 0 0 1 0,56"/>
    </g>
    <rect x="102" y="302" width="36" height="56" rx="8" fill="#ffffff" stroke="#202124" stroke-width="5"/>
    <line x1="112" y1="310" x2="128" y2="310" stroke="#202124" stroke-width="3" stroke-linecap="round"/>
    <text x="120" y="336" fill="#202124" font-size="12" font-weight="bold" text-anchor="middle">NFC</text>
    <text x="200" y="336" text-anchor="middle" fill="#5f6368" font-size="15" font-weight="bold">ou</text>
    <text x="295" y="296" text-anchor="middle" fill="#5f6368" font-size="12" font-weight="bold" letter-spacing="1">ESCANEIE O QR</text>
    <image href="${qr}" x="259" y="300" width="72" height="72"/>
  </svg>`;

  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf8">
<title>Arte de impressao - ${empresa}</title>
<style>
  @page { size: A4 portrait; margin: 8mm; }
  * { margin:0; padding:0; box-sizing:border-box; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
  body { font-family:Arial,sans-serif; background:#eee; display:flex; flex-direction:column; align-items:center; gap:6mm; padding:6mm; }
  .aviso { font-size:11px; color:#555; max-width:190mm; text-align:center; }
  @media print { .aviso{display:none} body{background:#fff;padding:0} }
  .stickers { display:grid; grid-template-columns:repeat(3,58mm); gap:5mm; page-break-before:always; padding-top:4mm; }
  svg { page-break-inside:avoid; }
</style></head><body>
  <div class="aviso"><b>${empresa}</b> &mdash; P&aacute;gina 1: 2 placas de 100&times;100mm (principal + reserva). P&aacute;gina 2: 6 adesivos de 58mm. Imprima em papel couch&eacute;/foto 230g+ com escala 100% (Ctrl+P), plastifique, cole a tag NFC atr&aacute;s e fita dupla-face no verso.</div>
  ${svgPlaca(100)}
  ${svgPlaca(100)}
  <div class="stickers">${Array(6).fill(svgPlaca(58)).join('')}</div>
</body></html>`;
}

app.get('/api/placa/:id', auth, async (req, res) => {
  if (req.params.id === 'demo') {
    return res.send(await htmlPlaca('https://g.page/r/EXEMPLO/review', 'Empresa de Exemplo'));
  }
  const o = loadOrders().find(x => x.id === req.params.id);
  if (!o || !o.reviewLink) return res.status(404).send('Pedido sem link de avaliação. Salve o link no /admin primeiro.');
  res.send(await htmlPlaca(o.reviewLink, o.empresa));
});

// ---------- QR code do pedido (PNG pronto pra imprimir no adesivo) ----------
app.get('/api/qr/:id', auth, async (req, res) => {
  const o = loadOrders().find(x => x.id === req.params.id);
  if (!o || !o.reviewLink) return res.status(404).send('Pedido sem link de avaliação');
  res.type('png');
  res.send(await QRCode.toBuffer(o.reviewLink, { width: 1000, margin: 2, errorCorrectionLevel: 'H' }));
});

app.listen(PORT, () => {
  console.log('AvaliaTap rodando em ' + BASE_URL);
  console.log('Painel: ' + BASE_URL + '/admin?pass=' + ADMIN_PASS);
  if (!MP_TOKEN) console.log('AVISO: MP_ACCESS_TOKEN nao configurado - checkout cai no fallback WhatsApp.');
});
