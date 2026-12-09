/**
 * ╔═╗ ╔═╗ ╔╦╗ ╦ ╔═╗ ╔═╗      ╔╗  ╔═╗ ╔╦╗
 * ║ ╦ ║ ║  ║  ║ ║   ╠═╣      ╠╩╗ ║ ║  ║
 * ╚═╝ ╚═╝  ╩  ╩ ╚═╝ ╩ ╩      ╚═╝ ╚═╝  ╩
 * @author ༄ Đev Šoberano ×͜×
 * @project L Bot — ANTI-BOT HARD (port do gotica-bot)
 *
 * Detecção por QUANTIDADE de aparelhos vinculados (USync devices):
 * quem entra com 2+ aparelhos (bot / WhatsApp Web / desktop) é banido
 * na ENTRADA, antes de conseguir fazer qualquer coisa.
 *
 * Lógica de detecção: AntiBot Max — Sharllys | ColumbinaBot
 * (https://columbinabot.com.br) — uso livre mantendo os créditos.
 *
 * Regras:
 *  - só roda nos grupos com antibothard: true (database/antibothard.json)
 *  - admins, dono (config.json owner) e o próprio bot são ISENTOS
 *  - resposta inconclusiva do USync → NUNCA remove (não chuta)
 *  - rate limit: 1 consulta por membro/60s e ~10 por minuto no total
 *  - entrada entrega @lid → consulta USync pelo próprio LID como recurso
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { DATABASE_DIR, CONFIG_FILE } from './paths.js';

const CFG_FILE = path.join(DATABASE_DIR, 'antibothard.json');
const INTERVALO_SCAN_MS = 60 * 1000; // 1 minuto

const limpar = jid => String(jid || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
const ehAdmin = p => p.admin === 'admin' || p.admin === 'superadmin' || p.admin === true;
const idsDe = p => [p.id, p.jid, p.lid, p.phoneNumber].filter(Boolean).map(limpar);
const pessoa = v => (typeof v === 'string' && /^\d{1,32}(?::\d{1,5})?@(s\.whatsapp\.net|lid)$/.test(v)) ? v.replace(/:\d+@/, '@') : '';

/** Socket atual (atualizado a cada createBotSocket/reconexão). */
let sockRef = null;

// ─────────────────────────────────────────────────────────────
//  CONFIG (database/antibothard.json → { "grupos": { gid: true } })
// ─────────────────────────────────────────────────────────────
function readCfg() {
    try {
        if (fs.existsSync(CFG_FILE)) {
            const raw = fs.readFileSync(CFG_FILE, 'utf-8');
            const parsed = raw ? JSON.parse(raw) : {};
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        }
    } catch (e) {
        console.error('[ANTIBOT-HARD] erro ao ler cfg:', e.message);
    }
    return {};
}

function writeCfg(cfg) {
    try {
        fs.mkdirSync(DATABASE_DIR, { recursive: true });
        fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2));
        return true;
    } catch (e) {
        console.error('[ANTIBOT-HARD] erro ao salvar cfg:', e.message);
        return false;
    }
}

export function antibotGrupoAtivo(gid) {
    const cfg = readCfg();
    return !!(cfg.grupos && typeof cfg.grupos === 'object' && cfg.grupos[gid] === true);
}

export function antibotSetGrupo(gid, on) {
    const cfg = readCfg();
    if (!cfg.grupos || typeof cfg.grupos !== 'object' || Array.isArray(cfg.grupos)) cfg.grupos = {};
    if (on) cfg.grupos[gid] = true;
    else delete cfg.grupos[gid];
    return writeCfg(cfg);
}

function listarGruposAtivos() {
    try {
        const cfg = readCfg();
        const g = cfg.grupos && typeof cfg.grupos === 'object' ? cfg.grupos : {};
        return Object.keys(g).filter(k => g[k] === true && k.endsWith('@g.us'));
    } catch (e) {
        return [];
    }
}

// ─────────────────────────────────────────────────────────────
//  EXCEÇÕES: dono, bot próprio e admins do grupo
// ─────────────────────────────────────────────────────────────
function numerosDoDono() {
    try {
        const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
        const lista = Array.isArray(c.owner) && c.owner.length ? c.owner : (c.numerodono ? [c.numerodono] : []);
        return lista.map(v => limpar(v)).filter(Boolean);
    } catch (e) {
        return [];
    }
}

function isento(alvoLimpo, groupMetadata, sock, participants) {
    if (!alvoLimpo) return true;
    if (numerosDoDono().includes(alvoLimpo)) return true;
    const botNum = limpar(sock?.user?.id || '');
    const botLid = limpar(sock?.user?.lid || '');
    if (alvoLimpo === botNum || (botLid && alvoLimpo === botLid)) return true;
    const lista = participants || groupMetadata?.participants || [];
    if (lista.some(p => idsDe(p).includes(alvoLimpo) && ehAdmin(p))) return true;
    return false;
}

/** Usado pelo comando pra checar se quem digitou é admin do grupo. */
export function antibotEhAdmin(groupMetadata, jid) {
    const alvo = limpar(jid);
    if (!alvo || !groupMetadata?.participants) return false;
    return groupMetadata.participants.some(p => idsDe(p).includes(alvo) && ehAdmin(p));
}

/** Resolve o JID (@lid ou @s.whatsapp.net) pro número real (PN). */
async function resolverPN(sock, sender, participants) {
    const s = String(sender || '');
    if (s.endsWith('@s.whatsapp.net')) return pessoa(s);
    const lista = participants || [];
    const alvo = lista.find(p => idsDe(p).includes(limpar(s)));
    if (alvo) {
        const pn = pessoa(alvo.phoneNumber) || pessoa(alvo.jid || alvo.id);
        if (pn && pn.endsWith('@s.whatsapp.net')) return pn;
    }
    try {
        const pn = await sock?.signalRepository?.lidMapping?.getPNForLID?.(s);
        if (pn) {
            const real = String(pn).includes('@') ? pn : `${limpar(pn)}@s.whatsapp.net`;
            if (real.endsWith('@s.whatsapp.net')) return pessoa(real);
        }
    } catch (e) { }
    // Último recurso: o próprio LID. O WhatsApp entrega quem acabou de
    // entrar como @lid e o USync aceita consultar pelo lid direto.
    if (s.endsWith('@lid')) return pessoa(s);
    return '';
}

// ─────────────────────────────────────────────────────────────
//  USYNC — quantos aparelhos a conta tem vinculados
// ─────────────────────────────────────────────────────────────
function criarConsultaDispositivos(alvo) {
    const jid = pessoa(alvo);
    if (!jid) throw new Error('Consulta de dispositivos inválida');
    return {
        tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'usync' }, content: [
            {
                tag: 'usync', attrs: { context: 'message', mode: 'query', sid: crypto.randomUUID(), last: 'true', index: '0' }, content: [
                    { tag: 'query', attrs: {}, content: [{ tag: 'devices', attrs: { version: '2' } }] },
                    { tag: 'list', attrs: {}, content: [{ tag: 'user', attrs: { jid }, content: [] }] }
                ]
            }
        ]
    };
}

const filhos = n => Array.isArray(n?.content) ? n.content : [];
const unico = (n, tag) => { const l = filhos(n).filter(f => f.tag === tag); return l.length === 1 ? l[0] : undefined; };

/**
 * Port fiel de contarDispositivosNaEntrada (AntiBot Max).
 * null = inconclusivo → NÃO remove ninguém.
 * O aparelho principal tem ID 0 e precisa estar na lista.
 */
function contarDispositivos(no, aliases) {
    if (!no || no.tag !== 'iq' || no.attrs?.type !== 'result' || filhos(no).some(n => n.tag === 'error')) return null;
    const usync = unico(no, 'usync');
    if (!usync || (usync.attrs.last !== undefined && usync.attrs.last !== 'true') || (usync.attrs.index !== undefined && usync.attrs.index !== '0')) return null;
    const resultado = unico(usync, 'result');
    if (filhos(usync).filter(n => n.tag === 'result').length > 1) return null;
    if (filhos(usync).some(n => n.tag === 'error') || (resultado && filhos(resultado).some(n => n.tag === 'error' || filhos(n).some(f => f.tag === 'error') || n.attrs.type === 'error'))) return null;
    const lista = unico(usync, 'list');
    const usuarios = lista && filhos(lista);
    if (!usuarios || usuarios.length !== 1 || usuarios[0].tag !== 'user') return null;
    const usuario = usuarios[0];
    const alvos = new Set(aliases.map(pessoa).filter(Boolean));
    if (!alvos.has(pessoa(usuario.attrs.jid)) || filhos(usuario).some(n => n.tag === 'error')) return null;
    const devices = unico(usuario, 'devices');
    if (!devices || filhos(devices).some(n => !['device-list', 'key-index-list'].includes(n.tag))) return null;
    const deviceList = unico(devices, 'device-list');
    if (!deviceList || !Array.isArray(deviceList.content) || !deviceList.content.length || deviceList.content.length > 128) return null;
    const ids = new Set();
    for (const d of deviceList.content) {
        if (d.tag !== 'device' || !/^\d{1,5}$/.test(d.attrs.id || '') || Number(d.attrs.id) > 65535 || ids.has(Number(d.attrs.id))) return null;
        if (d.content !== undefined && (!Array.isArray(d.content) || d.content.length)) return null;
        if (d.attrs['key-index'] !== undefined && (!/^\d{1,10}$/.test(d.attrs['key-index']) || Number(d.attrs['key-index']) > 0xffffffff)) return null;
        ids.add(Number(d.attrs.id));
    }
    return ids.has(0) ? ids.size : null;
}

// ─────────────────────────────────────────────────────────────
//  RATE LIMIT (nunca flooda o USync — isso derruba a sessão)
// ─────────────────────────────────────────────────────────────
const rate = { globalProx: 0, porMembro: new Map() };

/**
 * Espera a janela global liberar ANTES de verificar (scan/entrada).
 * Sem isso o rate limit PULAVA os membros: o loop avançava em 700ms e
 * todo mundo além do primeiro era descartado em silêncio.
 */
async function esperarSlotGlobal() {
    while (Date.now() < rate.globalProx) {
        await new Promise((r) => setTimeout(r, 250));
    }
}

// ─────────────────────────────────────────────────────────────
//  VERIFICAÇÃO PRINCIPAL
// ─────────────────────────────────────────────────────────────
async function verificarMembro(sock, grupo, sender, groupMetadata, participants) {
    const alvoLimpo = limpar(sender);
    if (!alvoLimpo) return;
    if (isento(alvoLimpo, groupMetadata, sock, participants)) return;

    const chave = `${grupo}:${alvoLimpo}`;
    // espera a janela global (em vez de pular o membro) e respeita o
    // cooldown de 60s por membro
    await esperarSlotGlobal();
    if ((rate.porMembro.get(chave) || 0) > Date.now()) {
        console.log(`[ANTIBOT-HARD] ${alvoLimpo} em cooldown de 60s — pulando`);
        return;
    }
    rate.porMembro.set(chave, Date.now() + 60_000);
    if (rate.porMembro.size > 4096) rate.porMembro.delete(rate.porMembro.keys().next().value);
    rate.globalProx = Date.now() + 6_000;

    const pn = await resolverPN(sock, sender, participants);
    if (!pn) {
        console.log(`[ANTIBOT-HARD] sem número resolvido pra ${sender} em ${grupo} — pulando`);
        return;
    }

    const aliases = [pn, String(sender || ''), pessoa(sender || '')].filter(Boolean);
    let total = null;
    try {
        const no = await sock.query(criarConsultaDispositivos(pn), 15_000);
        total = contarDispositivos(no, aliases);
    } catch (e) {
        console.log(`[ANTIBOT-HARD] USync falhou pra ${pn}: ${e.message}`);
        return;
    }

    if (total === null) {
        console.log(`[ANTIBOT-HARD] ${pn} em ${grupo}: USync inconclusivo — não remove`);
        return;
    }
    if (total <= 1) {
        console.log(`[ANTIBOT-HARD] ${pn} em ${grupo}: ${total} aparelho(s) — ok`);
        return;
    }

    // RE-CONFIRMA no servidor antes de remover (cargo/id podem ter mudado)
    let meta = null;
    try { meta = await sock.groupMetadata(grupo); } catch (e) { return; }
    if (!meta) return;
    const membros = meta.participants || [];
    const membro = membros.find(p => idsDe(p).includes(alvoLimpo)) ||
        membros.find(p => idsDe(p).includes(limpar(pn)));
    if (!membro) return;              // já saiu
    if (ehAdmin(membro)) return;      // virou admin no meio da consulta

    const botNum = limpar(sock.user?.id || '');
    const botLid = limpar(sock.user?.lid || '');
    const botEhAdmin = membros.some(p => (idsDe(p).includes(botNum) || (botLid && idsDe(p).includes(botLid))) && ehAdmin(p));
    if (!botEhAdmin) return;          // precisa ser admin pra remover

    console.log(`[ANTIBOT-HARD] Removendo ${pn} de ${grupo} — ${total} aparelhos vinculados`);

    const removido = await sock.groupParticipantsUpdate(grupo, [membro.id || pn], 'remove')
        .then(r => {
            const st = r?.[0]?.status;
            return st === 200 || st === '200' || st === 'ok';
        })
        .catch(e => { console.error('[ANTIBOT-HARD] falha ao remover:', e.message); return false; });
    if (!removido) return;

    const alvoJid = membro.id || pn;
    const texto =
        `*🛡️ 𝐀𝐍𝐓𝐈-𝐁𝐎𝐓 𝐇𝐀𝐑𝐃*\n\n` +
        `> @${alvoLimpo} foi removido por ter *${total} aparelhos vinculados* (bot / WhatsApp Web). 💀`;
    await sock.sendMessage(grupo, { text: texto, mentions: [alvoJid] }).catch(() => { });
}

// ─────────────────────────────────────────────────────────────
//  SCAN — varre todos os membros (comando e automático)
// ─────────────────────────────────────────────────────────────
async function varrerGrupoInterno(sock, groupJid) {
    let meta = null;
    try { meta = await sock.groupMetadata(groupJid); } catch (e) {
        console.log(`[ANTIBOT-HARD] groupMetadata falhou em ${groupJid}: ${e.message}`);
        return { verificados: 0, removidos: 0, erro: `não consegui ler o grupo (${e.message})` };
    }
    if (!meta?.participants?.length) {
        console.log(`[ANTIBOT-HARD] ${groupJid}: sem participantes visíveis — pulando scan`);
        return { verificados: 0, removidos: 0 };
    }

    const membros = meta.participants.filter(p => !ehAdmin(p));
    let verificados = 0;

    for (const p of membros) {
        const alvo = p.phoneNumber || p.id || p.jid;
        if (isento(limpar(alvo), meta, sock, meta.participants)) continue;
        try {
            await verificarMembro(sock, groupJid, alvo, meta, meta.participants);
            verificados++;
        } catch (e) {
            console.error('[ANTIBOT-HARD] erro no scan:', e.message);
        }
        await new Promise(r => setTimeout(r, 700)).catch(() => { });
    }

    // Conta os removidos de verdade: quem sumiu da lista de não-admins
    let removidos = 0;
    try {
        const depois = await sock.groupMetadata(groupJid);
        const restantes = (depois.participants || []).filter(p => !ehAdmin(p)).length;
        removidos = Math.max(0, membros.length - restantes);
    } catch (e) { }

    return { verificados, removidos };
}

/** Scan sob demanda (comando). Usa o socket guardado pelo init. */
export async function antibotVarrer(groupJid) {
    const sock = sockRef;
    if (!sock?.user) return { verificados: 0, removidos: 0, erro: 'bot offline no momento' };
    if (!antibotGrupoAtivo(groupJid)) {
        return { verificados: 0, removidos: 0, erro: 'anti-bot hard está DESLIGADO neste grupo (use on)' };
    }
    return varrerGrupoInterno(sock, groupJid);
}

// ─────────────────────────────────────────────────────────────
//  SCAN AUTOMÁTICO — a cada 1 minuto nos grupos com antibothard on.
//  Guard em global pra não acumular timers quando reconecta.
// ─────────────────────────────────────────────────────────────
let scanEmAndamento = false;

function iniciarScanAutomatico() {
    if (global.__lbotAntibotHardScan) return;
    global.__lbotAntibotHardScan = setInterval(async () => {
        if (scanEmAndamento) return;
        const sock = sockRef;
        if (!sock?.user) return;
        const grupos = listarGruposAtivos();
        if (!grupos.length) return;

        scanEmAndamento = true;
        console.log(`[ANTIBOT-HARD] scan automático: ${grupos.length} grupo(s) ativo(s)`);
        try {
            for (const gid of grupos) {
                await varrerGrupoInterno(sock, gid);
                await new Promise(r => setTimeout(r, 2000)); // respiro entre grupos
            }
        } catch (e) {
            console.error('[ANTIBOT-HARD] erro no scan automático:', e.message);
        } finally {
            scanEmAndamento = false;
        }
    }, INTERVALO_SCAN_MS);
    console.log(`[ANTIBOT-HARD] scan automático agendado (a cada ${INTERVALO_SCAN_MS / 60000} min)`);
}

// ─────────────────────────────────────────────────────────────
//  GATILHO DE ENTRADA — verifica quem entra ASSIM QUE entra
//  (mesmo evento do welcome). Guard por flag no handler pra não
//  duplicar nem no hot-reload nem na reconexão.
// ─────────────────────────────────────────────────────────────
function registrarListenerEntrada(sock) {
    if (!sock?.ev?.on) return;

    // remove QUALQUER listener antigo deste plugin neste socket
    try {
        const atuais = sock.ev.listeners?.('group-participants.update') || [];
        for (const h of atuais) {
            if (h?.__antibotHard) {
                try { sock.ev.off('group-participants.update', h); } catch (e) { }
            }
        }
    } catch (e) { }
    if (global.__lbotAntibotHardHandler) {
        try { sock.ev.off?.('group-participants.update', global.__lbotAntibotHardHandler); } catch (e) { }
    }

    const handler = (up) => {
        try {
            if (up?.action !== 'add') return;
            const grupo = up.id;
            if (!grupo?.endsWith?.('@g.us')) return;
            if (!antibotGrupoAtivo(grupo)) return;

            void (async () => {
                let meta = null;
                let membros = null;
                try {
                    meta = await sock.groupMetadata(grupo);
                    membros = meta?.participants || null;
                } catch (e) { /* sem metadata ainda — tenta sem ela */ }

                for (const p of (up.participants || [])) {
                    console.log(`[ANTIBOT-HARD] entrada detectada: ${p} em ${grupo}`);
                    try {
                        await verificarMembro(sock, grupo, p, meta, membros);
                    } catch (e) {
                        console.error('[ANTIBOT-HARD ERROR] entrada:', e.message);
                    }
                }
            })();
        } catch (e) {
            console.error('[ANTIBOT-HARD ERROR] listener:', e.message);
        }
    };

    handler.__antibotHard = true;
    global.__lbotAntibotHardHandler = handler;
    sock.ev.on('group-participants.update', handler);
    console.log('[ANTIBOT-HARD] listener de entrada registrado (group-participants.update)');
}

/** Chamado pelo connect.js depois de criar cada socket (e na reconexão). */
export function initAntibotHard(sock) {
    sockRef = sock;
    registrarListenerEntrada(sock);
    iniciarScanAutomatico();
}
