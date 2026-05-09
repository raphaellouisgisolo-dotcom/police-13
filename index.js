require('dotenv').config();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const cron = require('node-cron');
const axios = require('axios');
const cheerio = require('cheerio');
const {
  Client,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  EmbedBuilder
} = require('discord.js');

const DATA_FILE = path.join(__dirname, 'data.json');
const START_TIME = Date.now();
let lastError = null;
let clientReady = false;

function defaultData() {
  return {
    settings: {
      xpChannelId: null,
      valoNewsChannelId: null,
      valoNewsEnabled: false,
      lastValoUrl: null,
      publicUrl: process.env.PUBLIC_URL || '',
      overlayKey: crypto.randomBytes(16).toString('hex'),
      videoEnabled: true,
      videoDurationSeconds: 60,
      videoAllowAdmins: true,
      videoAllowedDomains: ['youtube.com', 'youtu.be', 'twitch.tv', 'clips.twitch.tv']
    },
    members: {},
    triggers: [],
    triggerHits: {},
    videoAllowedUsers: {},
    currentVideo: null,
    activeVoice: {},
    logs: []
  };
}

function loadData() {
  if (!fs.existsSync(DATA_FILE)) {
    const d = defaultData();
    saveData(d);
    return d;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return deepMerge(defaultData(), parsed);
  } catch (e) {
    console.error('DATA_FILE invalide, recréation:', e.message);
    const d = defaultData();
    saveData(d);
    return d;
  }
}

function deepMerge(base, extra) {
  for (const [k, v] of Object.entries(extra || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) base[k] = deepMerge(base[k] || {}, v);
    else base[k] = v;
  }
  return base;
}

let data = loadData();
function saveData(d = data) { fs.writeFileSync(DATA_FILE, JSON.stringify(d, null, 2)); }
function nowIso() { return new Date().toISOString(); }
function logEvent(type, payload = {}) {
  const row = { date: nowIso(), type, ...payload };
  data.logs.push(row);
  if (data.logs.length > 300) data.logs = data.logs.slice(-300);
  saveData();
  console.log(`[${type}]`, JSON.stringify(payload));
}
function setError(error, context = '') {
  lastError = { date: nowIso(), context, message: error?.message || String(error) };
  console.error('ERREUR', context, error);
  logEvent('ERROR', lastError);
}
function adminIds() { return (process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean); }
function isAdmin(userId) { return adminIds().includes(String(userId)); }
function getPublicUrl(req) {
  return data.settings.publicUrl || process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
}
function overlayUrl(req) { return `${getPublicUrl(req)}/overlay/video?key=${data.settings.overlayKey}`; }
function ensureMember(user) {
  const id = user.id || user;
  if (!data.members[id]) {
    data.members[id] = { id, username: user.tag || user.username || String(id), messagesWeek: 0, messagesMonth: 0, messagesTotal: 0, voiceMsWeek: 0, voiceMsMonth: 0, voiceMsTotal: 0, xpWeek: 0, xpMonth: 0, xpTotal: 0, warns: 0, lastActive: null };
  }
  if (user.tag || user.username) data.members[id].username = user.tag || user.username;
  return data.members[id];
}
function addXp(user, amount, reason) {
  const m = ensureMember(user);
  m.xpWeek += amount; m.xpMonth += amount; m.xpTotal += amount; m.lastActive = nowIso();
  saveData();
  return m;
}
function fmtMs(ms) {
  const h = Math.floor(ms / 3600000); const min = Math.floor((ms % 3600000) / 60000);
  return `${h}h ${min}m`;
}
function topMembers(field, limit = 10) {
  return Object.values(data.members).sort((a,b)=>(b[field]||0)-(a[field]||0)).slice(0, limit);
}
function isAllowedDomain(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return data.settings.videoAllowedDomains.some(d => host === d || host.endsWith(`.${d}`));
  } catch { return false; }
}
function isVideoAllowed(userId) {
  return (data.settings.videoAllowAdmins && isAdmin(userId)) || !!data.videoAllowedUsers[userId];
}
function htmlEscape(s='') { return String(s).replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c])); }
function videoEmbedHtml(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    if (u.hostname.includes('youtu.be')) {
      const id = u.pathname.slice(1);
      return `<iframe src="https://www.youtube.com/embed/${htmlEscape(id)}?autoplay=1" allow="autoplay; encrypted-media" allowfullscreen></iframe>`;
    }
    if (u.hostname.includes('youtube.com')) {
      const id = u.searchParams.get('v');
      if (id) return `<iframe src="https://www.youtube.com/embed/${htmlEscape(id)}?autoplay=1" allow="autoplay; encrypted-media" allowfullscreen></iframe>`;
    }
    return `<iframe src="${htmlEscape(url)}" allow="autoplay; encrypted-media" allowfullscreen></iframe>`;
  } catch { return ''; }
}

const commands = [
  new SlashCommandBuilder().setName('ntm').setDescription('Vérifie si le bot est fonctionnel.'),
  new SlashCommandBuilder().setName('overlay_url').setDescription('Donne l’URL overlay vidéo OBS.'),
  new SlashCommandBuilder().setName('video').setDescription('Envoie une vidéo vers l’overlay OBS.').addStringOption(o=>o.setName('lien').setDescription('Lien YouTube/Twitch').setRequired(true)),
  new SlashCommandBuilder().setName('video_clear').setDescription('Efface la vidéo actuelle.'),
  new SlashCommandBuilder().setName('video_allow').setDescription('Autorise une personne à utiliser /video.').addUserOption(o=>o.setName('membre').setDescription('Membre').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName('video_deny').setDescription('Retire le droit /video.').addUserOption(o=>o.setName('membre').setDescription('Membre').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName('video_permissions').setDescription('Liste les personnes autorisées pour /video.'),
  new SlashCommandBuilder().setName('clear').setDescription('Supprime des messages dans le salon actuel.').addIntegerOption(o=>o.setName('nombre').setDescription('1 à 100').setMinValue(1).setMaxValue(100).setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName('clear_user').setDescription('Supprime les messages récents d’un membre.').addUserOption(o=>o.setName('membre').setDescription('Membre').setRequired(true)).addIntegerOption(o=>o.setName('nombre').setDescription('Messages à scanner').setMinValue(1).setMaxValue(500).setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName('trigger_add').setDescription('Ajoute un mot trigger.').addStringOption(o=>o.setName('mot').setDescription('Mot').setRequired(true)).addStringOption(o=>o.setName('action').setDescription('Action').setRequired(true).addChoices({name:'prévenir', value:'alert'}, {name:'supprimer', value:'delete'}, {name:'warn', value:'warn'}, {name:'timeout 5 min', value:'timeout_5m'}, {name:'timeout 1 h', value:'timeout_1h'})).addIntegerOption(o=>o.setName('limite').setDescription('Au bout de combien de triggers').setMinValue(1).setMaxValue(50).setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName('trigger_list').setDescription('Liste les triggers.'),
  new SlashCommandBuilder().setName('trigger_remove').setDescription('Supprime un trigger.').addStringOption(o=>o.setName('id').setDescription('ID du trigger').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName('trigger_toggle').setDescription('Active/désactive un trigger.').addStringOption(o=>o.setName('id').setDescription('ID du trigger').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName('xp').setDescription('Affiche ton XP ou celui d’un membre.').addUserOption(o=>o.setName('membre').setDescription('Membre').setRequired(false)),
  new SlashCommandBuilder().setName('leaderboard').setDescription('Affiche le leaderboard XP hebdo.'),
  new SlashCommandBuilder().setName('xp_channel').setDescription('Choisit le salon des annonces XP.').addChannelOption(o=>o.setName('salon').setDescription('Salon').addChannelTypes(ChannelType.GuildText).setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName('weekly_reset').setDescription('Reset manuel du leaderboard hebdo.').setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName('monthly_announce').setDescription('Annonce manuelle du top mensuel.').setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName('valo_news').setDescription('Configure le salon des annonces VALORANT.').addChannelOption(o=>o.setName('salon').setDescription('Salon').addChannelTypes(ChannelType.GuildText).setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName('valo_test').setDescription('Teste l’annonce VALORANT.').setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
].map(c=>c.toJSON());

async function registerCommands() {
  if (!process.env.DISCORD_TOKEN || !process.env.CLIENT_ID || !process.env.GUILD_ID) throw new Error('Variables DISCORD_TOKEN, CLIENT_ID ou GUILD_ID manquantes.');
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  console.log('🚀 Enregistrement des commandes slash...');
  await rest.put(Routes.applicationGuildCommands(process.env.CLIENT_ID, process.env.GUILD_ID), { body: commands });
  console.log('✅ Commandes slash enregistrées.');
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMembers], partials: [Partials.Channel] });

async function announceMonthly() {
  const top = topMembers('xpMonth', 3);
  if (!top.length) return;
  const lines = ['🎉 **Classement mensuel terminé !**'];
  ['🥇', '🥈', '🥉'].forEach((medal, i) => { if (top[i]) lines.push(`${medal} GG <@${top[i].id}> — **${top[i].xpMonth} XP**`); });
  lines.push('\nGG au top 1, 2 et 3 !');
  const channelId = data.settings.xpChannelId;
  if (channelId) {
    const ch = await client.channels.fetch(channelId).catch(()=>null);
    if (ch) await ch.send(lines.join('\n')).catch(e=>setError(e,'monthly announce'));
  }
  logEvent('MONTHLY_ANNOUNCE', { top });
}
function weeklyReset() {
  for (const m of Object.values(data.members)) { m.messagesWeek = 0; m.voiceMsWeek = 0; m.xpWeek = 0; }
  saveData();
  logEvent('WEEKLY_RESET');
}
function monthlyReset() {
  for (const m of Object.values(data.members)) { m.messagesMonth = 0; m.voiceMsMonth = 0; m.xpMonth = 0; }
  saveData();
  logEvent('MONTHLY_RESET');
}

async function fetchLatestValoNews() {
  const url = 'https://playvalorant.com/fr-fr/news/';
  const res = await axios.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 15000 });
  const $ = cheerio.load(res.data);
  const links = [];
  $('a').each((_, el) => {
    const href = $(el).attr('href');
    const title = $(el).text().replace(/\s+/g,' ').trim();
    if (!href || !title) return;
    if (!href.includes('/fr-fr/news/')) return;
    const full = href.startsWith('http') ? href : `https://playvalorant.com${href}`;
    if (!links.find(x=>x.url===full)) links.push({ title, url: full });
  });
  return links[0] || { title: 'Actus VALORANT', url };
}
async function postValoNews(force=false) {
  const latest = await fetchLatestValoNews();
  if (!force && data.settings.lastValoUrl === latest.url) return false;
  const channelId = data.settings.valoNewsChannelId;
  if (!channelId) return false;
  const ch = await client.channels.fetch(channelId).catch(()=>null);
  if (!ch) return false;
  await ch.send({ embeds: [new EmbedBuilder().setTitle(`📰 ${latest.title}`).setURL(latest.url).setDescription('Nouvelle actu VALORANT.').addFields({ name: 'Source', value: `[Riot Games officiel](${latest.url})` }).setTimestamp()] });
  data.settings.lastValoUrl = latest.url; saveData();
  return true;
}

client.on('ready', () => {
  clientReady = true;
  console.log('=================================');
  console.log('✅ BOT CONNECTÉ À DISCORD');
  console.log(`🤖 ${client.user.tag}`);
  console.log('=================================');
  logEvent('BOT_CONNECTED', { bot: client.user.tag });
  cron.schedule('0 0 * * 0', weeklyReset, { timezone: 'Europe/Paris' });
  cron.schedule('59 23 28-31 * *', async () => {
    const d = new Date();
    const tomorrow = new Date(d); tomorrow.setDate(d.getDate()+1);
    if (tomorrow.getDate() === 1) { await announceMonthly(); monthlyReset(); }
  }, { timezone: 'Europe/Paris' });
  cron.schedule('*/30 * * * *', async () => { if (data.settings.valoNewsEnabled) await postValoNews(false).catch(e=>setError(e,'valo cron')); }, { timezone: 'Europe/Paris' });
});
client.on('error', e=>setError(e,'discord client'));
client.on('shardError', e=>setError(e,'discord shard'));

client.on('messageCreate', async message => {
  try {
    if (!message.guild || message.author.bot) return;
    const m = ensureMember(message.author);
    m.messagesWeek++; m.messagesMonth++; m.messagesTotal++; m.lastActive = nowIso();
    addXp(message.author, 5, 'message');
    const content = (message.content || '').toLowerCase();
    for (const tr of data.triggers.filter(t=>t.enabled)) {
      if (!content.includes(String(tr.word).toLowerCase())) continue;
      const key = `${message.guild.id}:${message.author.id}:${tr.id}`;
      data.triggerHits[key] = (data.triggerHits[key] || 0) + 1;
      const count = data.triggerHits[key];
      logEvent('TRIGGER_HIT', { user: message.author.tag, word: tr.word, count, action: tr.action });
      if (count >= tr.limit) {
        if (tr.action === 'delete' || tr.action === 'warn' || tr.action.startsWith('timeout')) await message.delete().catch(()=>{});
        if (tr.action === 'alert') await message.channel.send(`⚠️ Trigger détecté chez ${message.author} : **${tr.word}**`).catch(()=>{});
        if (tr.action === 'warn') { m.warns++; await message.channel.send(`${message.author}, avertissement pour mot interdit.`).catch(()=>{}); }
        if (tr.action === 'timeout_5m') await message.member?.timeout(5*60*1000, `Trigger ${tr.word}`).catch(()=>{});
        if (tr.action === 'timeout_1h') await message.member?.timeout(60*60*1000, `Trigger ${tr.word}`).catch(()=>{});
        data.triggerHits[key] = 0;
      }
      break;
    }
    saveData();
  } catch (e) { setError(e, 'messageCreate'); }
});
client.on('voiceStateUpdate', (oldState, newState) => {
  try {
    const user = newState.member?.user || oldState.member?.user;
    if (!user || user.bot) return;
    const id = user.id;
    if (!oldState.channelId && newState.channelId) data.activeVoice[id] = Date.now();
    if (oldState.channelId && !newState.channelId) {
      const start = data.activeVoice[id];
      if (start) {
        const ms = Date.now() - start;
        const m = ensureMember(user); m.voiceMsWeek += ms; m.voiceMsMonth += ms; m.voiceMsTotal += ms;
        const xp = Math.floor(ms / 60000) * 2;
        addXp(user, xp, 'voice');
        delete data.activeVoice[id]; saveData();
      }
    }
    if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) data.activeVoice[id] = Date.now();
  } catch (e) { setError(e, 'voiceStateUpdate'); }
});

client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;
  try {
    const cmd = interaction.commandName;
    if (cmd === 'ntm') {
      const uptime = Math.floor((Date.now()-START_TIME)/1000);
      return interaction.reply({ ephemeral: true, content: `✅ **Bot fonctionnel**\nPing: ${client.ws.ping}ms\nUptime: ${Math.floor(uptime/60)} min\nMembres suivis: ${Object.keys(data.members).length}\nTriggers actifs: ${data.triggers.filter(t=>t.enabled).length}\nDernière erreur: ${lastError ? `${lastError.context} - ${lastError.message}` : 'aucune'}` });
    }
    if (cmd === 'overlay_url') {
      const url = `${data.settings.publicUrl || process.env.PUBLIC_URL || 'https://TON-DOMAINE-RAILWAY'}/overlay/video?key=${data.settings.overlayKey}`;
      return interaction.reply({ ephemeral: true, content: `🎥 URL overlay OBS :\n${url}` });
    }
    if (cmd === 'video') {
      if (!isVideoAllowed(interaction.user.id)) return interaction.reply({ ephemeral:true, content:'❌ Tu n’as pas le droit d’utiliser /video.' });
      const link = interaction.options.getString('lien');
      if (!data.settings.videoEnabled) return interaction.reply({ ephemeral:true, content:'❌ La vidéo est désactivée.' });
      if (!isAllowedDomain(link)) return interaction.reply({ ephemeral:true, content:`❌ Domaine non autorisé. Domaines: ${data.settings.videoAllowedDomains.join(', ')}` });
      data.currentVideo = { url: link, byId: interaction.user.id, byName: interaction.user.tag, date: nowIso(), until: Date.now() + (data.settings.videoDurationSeconds * 1000) };
      saveData(); logEvent('VIDEO_SET', data.currentVideo);
      return interaction.reply({ content:`🎥 Vidéo envoyée sur l’overlay par **${interaction.user.username}**.` });
    }
    if (cmd === 'video_clear') { data.currentVideo = null; saveData(); return interaction.reply({ ephemeral:true, content:'✅ Vidéo effacée.' }); }
    if (cmd === 'video_allow') { const u = interaction.options.getUser('membre'); data.videoAllowedUsers[u.id] = u.tag; saveData(); return interaction.reply({ ephemeral:true, content:`✅ ${u.tag} peut utiliser /video.` }); }
    if (cmd === 'video_deny') { const u = interaction.options.getUser('membre'); delete data.videoAllowedUsers[u.id]; saveData(); return interaction.reply({ ephemeral:true, content:`✅ ${u.tag} retiré.` }); }
    if (cmd === 'video_permissions') { return interaction.reply({ ephemeral:true, content: Object.values(data.videoAllowedUsers).join('\n') || 'Personne autorisé.' }); }
    if (cmd === 'clear') { const n = interaction.options.getInteger('nombre'); await interaction.deferReply({ ephemeral:true }); const msgs = await interaction.channel.messages.fetch({ limit: n }); await interaction.channel.bulkDelete(msgs, true); return interaction.editReply(`✅ ${msgs.size} messages supprimés.`); }
    if (cmd === 'clear_user') { await interaction.deferReply({ ephemeral:true }); const u = interaction.options.getUser('membre'); const n = interaction.options.getInteger('nombre'); const msgs = await interaction.channel.messages.fetch({ limit: Math.min(n, 100) }); const targets = msgs.filter(m=>m.author.id===u.id); await interaction.channel.bulkDelete(targets, true); return interaction.editReply(`✅ ${targets.size} messages de ${u.tag} supprimés.`); }
    if (cmd === 'trigger_add') { const tr = { id: `trg_${Date.now()}`, word: interaction.options.getString('mot'), action: interaction.options.getString('action'), limit: interaction.options.getInteger('limite'), enabled: true }; data.triggers.push(tr); saveData(); return interaction.reply({ ephemeral:true, content:`✅ Trigger ajouté: ${tr.id}` }); }
    if (cmd === 'trigger_list') { return interaction.reply({ ephemeral:true, content: data.triggers.map(t=>`${t.id} | ${t.enabled?'ON':'OFF'} | ${t.word} | ${t.action} | limite ${t.limit}`).join('\n') || 'Aucun trigger.' }); }
    if (cmd === 'trigger_remove') { const id = interaction.options.getString('id'); data.triggers = data.triggers.filter(t=>t.id!==id); saveData(); return interaction.reply({ ephemeral:true, content:`✅ Trigger supprimé: ${id}` }); }
    if (cmd === 'trigger_toggle') { const t = data.triggers.find(x=>x.id===interaction.options.getString('id')); if (!t) return interaction.reply({ ephemeral:true, content:'Introuvable.' }); t.enabled = !t.enabled; saveData(); return interaction.reply({ ephemeral:true, content:`✅ ${t.id} = ${t.enabled?'ON':'OFF'}` }); }
    if (cmd === 'xp') { const u = interaction.options.getUser('membre') || interaction.user; const m = ensureMember(u); return interaction.reply({ content:`🏆 **${m.username}**\nXP semaine: ${m.xpWeek}\nXP mois: ${m.xpMonth}\nMessages semaine: ${m.messagesWeek}\nVocal semaine: ${fmtMs(m.voiceMsWeek)}` }); }
    if (cmd === 'leaderboard') { const lines = topMembers('xpWeek', 10).map((m,i)=>`${i+1}. ${m.username} — ${m.xpWeek} XP`); return interaction.reply(lines.join('\n') || 'Aucun XP.'); }
    if (cmd === 'xp_channel') { const ch = interaction.options.getChannel('salon'); data.settings.xpChannelId = ch.id; saveData(); return interaction.reply({ ephemeral:true, content:`✅ Salon XP: #${ch.name}` }); }
    if (cmd === 'weekly_reset') { weeklyReset(); return interaction.reply({ ephemeral:true, content:'✅ Leaderboard semaine reset.' }); }
    if (cmd === 'monthly_announce') { await announceMonthly(); return interaction.reply({ ephemeral:true, content:'✅ Top mensuel annoncé.' }); }
    if (cmd === 'valo_news') { const ch = interaction.options.getChannel('salon'); data.settings.valoNewsChannelId = ch.id; data.settings.valoNewsEnabled = true; saveData(); return interaction.reply({ ephemeral:true, content:`✅ Actus VALORANT dans #${ch.name}` }); }
    if (cmd === 'valo_test') { await interaction.deferReply({ephemeral:true}); const ok = await postValoNews(true); return interaction.editReply(ok ? '✅ Test envoyé.' : '❌ Salon VALORANT non configuré.'); }
  } catch (e) { setError(e, `interaction ${interaction.commandName}`); if (interaction.deferred || interaction.replied) return interaction.editReply('❌ Erreur. Regarde Railway logs.').catch(()=>{}); return interaction.reply({ ephemeral:true, content:'❌ Erreur. Regarde Railway logs.' }).catch(()=>{}); }
});

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(session({ secret: process.env.SESSION_SECRET || 'change-me', resave: false, saveUninitialized: false }));
function requirePanel(req,res,next){ if(req.session.ok) return next(); res.redirect('/login'); }
app.get('/login',(req,res)=>res.send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:Arial;background:#111827;color:white;display:grid;place-items:center;height:100vh}form{background:#1f2937;padding:24px;border-radius:16px}input,button{padding:12px;border-radius:8px;border:0;margin:6px;width:260px}button{background:#5865f2;color:white}</style><form method="post"><h1>Panel Police Bot</h1><input name="code" type="password" placeholder="Code admin"><button>Entrer</button></form>`));
app.post('/login',(req,res)=>{ if(req.body.code && req.body.code===process.env.ADMIN_CODE){ req.session.ok=true; return res.redirect('/'); } res.status(403).send('Code faux'); });
app.get('/logout',(req,res)=>{ req.session.destroy(()=>res.redirect('/login')); });
app.get('/', requirePanel, async (req,res)=>{
  const ov = overlayUrl(req);
  const lb = topMembers('xpWeek',10).map((m,i)=>`<tr><td>${i+1}</td><td>${htmlEscape(m.username)}</td><td>${m.xpWeek}</td><td>${m.messagesWeek}</td><td>${fmtMs(m.voiceMsWeek)}</td></tr>`).join('');
  const triggers = data.triggers.map(t=>`<tr><td>${t.id}</td><td>${htmlEscape(t.word)}</td><td>${t.action}</td><td>${t.limit}</td><td>${t.enabled?'ON':'OFF'}</td><td><form method="post" action="/trigger/remove"><input type="hidden" name="id" value="${t.id}"><button>Supprimer</button></form><form method="post" action="/trigger/toggle"><input type="hidden" name="id" value="${t.id}"><button>ON/OFF</button></form></td></tr>`).join('');
  const allowed = Object.entries(data.videoAllowedUsers).map(([id,name])=>`<tr><td>${htmlEscape(name)}</td><td><form method="post" action="/video/deny"><input type="hidden" name="id" value="${id}"><button>Retirer</button></form></td></tr>`).join('');
  const logs = data.logs.slice(-50).reverse().map(l=>`<pre>${htmlEscape(JSON.stringify(l,null,2))}</pre>`).join('');
  res.send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:Arial;background:#111827;color:#f9fafb;margin:0}.wrap{max-width:1200px;margin:auto;padding:24px}.card{background:#1f2937;padding:18px;border-radius:16px;margin:16px 0}input,select,button{padding:10px;border-radius:8px;border:0;margin:4px}button{background:#5865f2;color:white;cursor:pointer}table{width:100%;border-collapse:collapse}td,th{border-bottom:1px solid #374151;padding:8px}pre{background:#030712;padding:10px;border-radius:8px;overflow:auto}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}</style><div class="wrap"><h1>Panel Police Bot</h1><p><a href="/logout" style="color:white">Déconnexion</a></p><div class="card"><h2>État</h2><p>Discord: ${clientReady?'✅ connecté':'❌ pas connecté'} | Ping: ${client.ws.ping}ms | Dernière erreur: ${lastError?htmlEscape(lastError.message):'aucune'}</p><p><b>URL overlay OBS:</b></p><input style="width:90%" readonly value="${htmlEscape(ov)}"><p>OBS → Source navigateur → colle cette URL.</p></div><div class="grid"><div class="card"><h2>Vidéos OBS/Twitch</h2><form method="post" action="/video/settings"><label><input type="checkbox" name="enabled" ${data.settings.videoEnabled?'checked':''}> Activer /video</label><br><label><input type="checkbox" name="allowAdmins" ${data.settings.videoAllowAdmins?'checked':''}> Admins autorisés</label><br><input name="duration" type="number" value="${data.settings.videoDurationSeconds}" min="5"> durée secondes<br><input name="domains" style="width:90%" value="${htmlEscape(data.settings.videoAllowedDomains.join(','))}"><br><button>Enregistrer</button></form><form method="post" action="/video/key"><button>Générer nouvelle clé overlay</button></form><form method="post" action="/video/send"><input name="url" style="width:80%" placeholder="Lien vidéo"><button>Envoyer</button></form><form method="post" action="/video/clear"><button>Effacer vidéo</button></form><h3>Autoriser pseudo Discord</h3><form method="post" action="/video/allow"><input name="username" placeholder="Pseudo affiché"><input name="id" placeholder="ID Discord si tu l’as"><button>Ajouter</button></form><table>${allowed}</table></div><div class="card"><h2>Triggers</h2><form method="post" action="/trigger/add"><input name="word" placeholder="mot"><select name="action"><option value="alert">prévenir</option><option value="delete">supprimer</option><option value="warn">warn</option><option value="timeout_5m">timeout 5 min</option><option value="timeout_1h">timeout 1 h</option></select><input name="limit" type="number" value="1" min="1"><button>Ajouter</button></form><table><tr><th>ID</th><th>Mot</th><th>Action</th><th>Limite</th><th>État</th><th></th></tr>${triggers}</table></div></div><div class="card"><h2>Leaderboard semaine</h2><table><tr><th>#</th><th>Pseudo</th><th>XP</th><th>Messages</th><th>Vocal</th></tr>${lb}</table><form method="post" action="/weekly_reset"><button>Reset semaine maintenant</button></form><form method="post" action="/monthly_announce"><button>Annoncer top mensuel maintenant</button></form></div><div class="card"><h2>VALORANT</h2><form method="post" action="/valo/settings"><label><input type="checkbox" name="enabled" ${data.settings.valoNewsEnabled?'checked':''}> Activer actus auto</label><input name="channelId" value="${data.settings.valoNewsChannelId||''}" placeholder="ID salon annonces"><button>Enregistrer</button></form><form method="post" action="/valo/test"><button>Tester annonce VALORANT</button></form></div><div class="card"><h2>Logs</h2>${logs}</div></div>`);
});
app.post('/video/settings', requirePanel, (req,res)=>{ data.settings.videoEnabled=!!req.body.enabled; data.settings.videoAllowAdmins=!!req.body.allowAdmins; data.settings.videoDurationSeconds=Math.max(5, Number(req.body.duration)||60); data.settings.videoAllowedDomains=String(req.body.domains||'youtube.com,youtu.be,twitch.tv').split(',').map(s=>s.trim()).filter(Boolean); saveData(); res.redirect('/'); });
app.post('/video/key', requirePanel, (req,res)=>{ data.settings.overlayKey=crypto.randomBytes(16).toString('hex'); saveData(); res.redirect('/'); });
app.post('/video/send', requirePanel, (req,res)=>{ if(isAllowedDomain(req.body.url)){ data.currentVideo={url:req.body.url,byName:'Panel',date:nowIso(),until:Date.now()+data.settings.videoDurationSeconds*1000}; saveData(); } res.redirect('/'); });
app.post('/video/clear', requirePanel, (req,res)=>{ data.currentVideo=null; saveData(); res.redirect('/'); });
app.post('/video/allow', requirePanel, (req,res)=>{ const id=req.body.id||`manual_${Date.now()}`; data.videoAllowedUsers[id]=req.body.username||id; saveData(); res.redirect('/'); });
app.post('/video/deny', requirePanel, (req,res)=>{ delete data.videoAllowedUsers[req.body.id]; saveData(); res.redirect('/'); });
app.post('/trigger/add', requirePanel, (req,res)=>{ data.triggers.push({id:`trg_${Date.now()}`,word:req.body.word,action:req.body.action,limit:Number(req.body.limit)||1,enabled:true}); saveData(); res.redirect('/'); });
app.post('/trigger/remove', requirePanel, (req,res)=>{ data.triggers=data.triggers.filter(t=>t.id!==req.body.id); saveData(); res.redirect('/'); });
app.post('/trigger/toggle', requirePanel, (req,res)=>{ const t=data.triggers.find(x=>x.id===req.body.id); if(t)t.enabled=!t.enabled; saveData(); res.redirect('/'); });
app.post('/weekly_reset', requirePanel, (req,res)=>{ weeklyReset(); res.redirect('/'); });
app.post('/monthly_announce', requirePanel, async (req,res)=>{ await announceMonthly(); res.redirect('/'); });
app.post('/valo/settings', requirePanel, (req,res)=>{ data.settings.valoNewsEnabled=!!req.body.enabled; data.settings.valoNewsChannelId=req.body.channelId||null; saveData(); res.redirect('/'); });
app.post('/valo/test', requirePanel, async (req,res)=>{ await postValoNews(true).catch(e=>setError(e,'valo test panel')); res.redirect('/'); });
app.get('/overlay/video', (req,res)=>{
  if (req.query.key !== data.settings.overlayKey) return res.status(403).send('Forbidden');
  const v = data.currentVideo;
  const expired = v && v.until && Date.now() > v.until;
  if (expired) { data.currentVideo=null; saveData(); }
  const html = data.currentVideo ? videoEmbedHtml(data.currentVideo.url) : '';
  res.send(`<!doctype html><html><head><meta http-equiv="refresh" content="3"><style>html,body{margin:0;background:transparent;width:100%;height:100%;overflow:hidden}iframe{width:100vw;height:100vh;border:0}</style></head><body>${html}</body></html>`);
});

async function main() {
  try { await registerCommands(); } catch(e) { setError(e,'register commands'); process.exit(1); }
  if (process.argv.includes('--register-only')) process.exit(0);
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`🌐 Panel lancé sur le port ${PORT}`));
  console.log('🚀 Tentative de connexion à Discord...');
  await client.login(process.env.DISCORD_TOKEN);
}
main().catch(e=>{ setError(e,'main'); process.exit(1); });
