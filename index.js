require('dotenv').config();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const axios = require('axios');
const cheerio = require('cheerio');
const cron = require('node-cron');

const {
  Client,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  ChannelType,
  PermissionFlagsBits,
  EmbedBuilder
} = require('discord.js');

const DATA_DIR = path.join(__dirname, 'data');
const LOG_DIR = path.join(__dirname, 'logs');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const LOG_FILE = path.join(LOG_DIR, 'bot.log');
const VALORANT_GAME_UPDATES_URL = 'https://playvalorant.com/fr-fr/news/game-updates/';

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

function defaultDb() {
  return {
    settings: {
      xpChannelId: null,
      publicUrl: process.env.PUBLIC_URL || '',
      timezone: process.env.TZ || 'Europe/Paris'
    },
    permissions: { roles: [], users: [] },
    users: {},
    triggers: [],
    video: {
      enabled: true,
      overlayKey: crypto.randomBytes(16).toString('hex'),
      allowedUsers: [],
      allowedDomains: ['youtube.com', 'youtu.be', 'twitch.tv'],
      durationSeconds: 120,
      adminsCanUse: true,
      current: null
    },
    valorant: {
      enabled: false,
      channelId: null,
      sourceUrl: VALORANT_GAME_UPDATES_URL,
      lastPostedUrl: null,
      onlyGameUpdates: true,
      filters: {
        allow: [
          'patch', 'notes de patch', 'mise à jour', 'mises à jour', 'game update',
          'skin', 'skins', 'collection', 'pack', 'bundle', 'marché nocturne',
          'night market', 'rotation', 'map', 'carte', 'cartes', 'mappool',
          'agent', 'mode', 'ranked', 'classé', 'équilibrage', 'nerf', 'buff',
          'correction', 'bug', 'boutique'
        ],
        block: [
          'esport', 'esports', 'vct', 'champions tour', 'masters', 'challengers',
          'game changers', 'billetterie', 'billets', 'watch party', 'interview',
          'community', 'communauté', 'cosplay', 'fan art', 'créateur', 'creator',
          'podcast'
        ]
      }
    },
    invites: { cache: {}, joins: {} },
    logs: { lastError: null }
  };
}

function mergeDb(db) {
  const base = defaultDb();
  const merged = {
    ...base,
    ...db,
    settings: { ...base.settings, ...(db.settings || {}) },
    permissions: { ...base.permissions, ...(db.permissions || {}) },
    video: { ...base.video, ...(db.video || {}) },
    valorant: {
      ...base.valorant,
      ...(db.valorant || {}),
      filters: { ...base.valorant.filters, ...((db.valorant || {}).filters || {}) }
    },
    invites: { ...base.invites, ...(db.invites || {}) },
    logs: { ...base.logs, ...(db.logs || {}) }
  };
  if (!merged.video.overlayKey) merged.video.overlayKey = crypto.randomBytes(16).toString('hex');
  if (!merged.valorant.sourceUrl || merged.valorant.sourceUrl.includes('/fr-fr/news/') && !merged.valorant.sourceUrl.includes('/game-updates/')) {
    merged.valorant.sourceUrl = VALORANT_GAME_UPDATES_URL;
  }
  return merged;
}

function loadDb() {
  if (!fs.existsSync(DB_FILE)) {
    const db = defaultDb();
    saveDb(db);
    return db;
  }
  try {
    return mergeDb(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
  } catch (error) {
    console.error('DB cassée, nouvelle DB créée:', error);
    const db = defaultDb();
    saveDb(db);
    return db;
  }
}

function saveDb(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

function logEvent(type, data = {}) {
  const line = { date: new Date().toISOString(), type, ...data };
  fs.appendFileSync(LOG_FILE, JSON.stringify(line) + '\n');
  if (type.includes('ERROR') || type.includes('FAILED')) {
    const db = loadDb();
    db.logs.lastError = line;
    saveDb(db);
  }
  console.log(`[${type}]`, data);
}

function getAdminIds() {
  return String(process.env.ADMIN_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
}
function isAdmin(userId) { return getAdminIds().includes(userId); }
function ensureUser(db, userId, username = 'unknown') {
  if (!db.users[userId]) {
    db.users[userId] = {
      id: userId,
      username,
      messages: 0,
      weeklyMessages: 0,
      monthlyMessages: 0,
      xp: 0,
      weeklyXp: 0,
      monthlyXp: 0,
      voiceMs: 0,
      weeklyVoiceMs: 0,
      monthlyVoiceMs: 0,
      voiceJoinAt: null,
      triggerHits: {},
      warnings: 0,
      invites: 0,
      invitedBy: null,
      lastActivity: null
    };
  }
  db.users[userId].username = username;
  return db.users[userId];
}
function memberCanUse(member) {
  if (!member) return false;
  const db = loadDb();
  if (isAdmin(member.id)) return true;
  if (db.permissions.users.includes(member.id)) return true;
  return db.permissions.roles.some(roleId => member.roles.cache.has(roleId));
}
function formatMs(ms) {
  const m = Math.floor((ms || 0) / 60000);
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
function safeHtml(value) {
  return String(value || '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
function getPublicUrl(req = null) {
  const db = loadDb();
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  if (db.settings.publicUrl) return db.settings.publicUrl.replace(/\/$/, '');
  if (req) return `${req.protocol}://${req.get('host')}`;
  return 'https://police-1-production.up.railway.app';
}
function normalizeUrlDomain(url) {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; }
}
function toEmbedUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'youtube.com' && u.searchParams.get('v')) return `https://www.youtube.com/embed/${u.searchParams.get('v')}?autoplay=1`;
    if (host === 'youtu.be') return `https://www.youtube.com/embed/${u.pathname.replace('/', '')}?autoplay=1`;
    if (host === 'twitch.tv') {
      const channel = u.pathname.split('/').filter(Boolean)[0];
      const parent = (process.env.PUBLIC_URL || '').replace(/^https?:\/\//, '') || process.env.RAILWAY_PUBLIC_DOMAIN || 'localhost';
      return `https://player.twitch.tv/?channel=${channel}&parent=${parent}&autoplay=true`;
    }
    return url;
  } catch { return url; }
}
async function replySafe(interaction, payload) {
  if (interaction.deferred || interaction.replied) return interaction.editReply(payload).catch(console.error);
  return interaction.reply(payload).catch(console.error);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildInvites,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Channel, Partials.Message, Partials.GuildMember]
});

const commands = [
  new SlashCommandBuilder().setName('ntm').setDescription('Vérifie si le bot est fonctionnel.'),
  new SlashCommandBuilder().setName('clear').setDescription('Supprime les derniers messages du salon.').addIntegerOption(o => o.setName('nombre').setDescription('Nombre').setMinValue(1).setMaxValue(100).setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName('clear_user').setDescription('Supprime les messages récents d’un membre.').addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true)).addIntegerOption(o => o.setName('nombre').setDescription('Messages à scanner').setMinValue(1).setMaxValue(500).setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName('clear_word').setDescription('Supprime les messages contenant un mot.').addStringOption(o => o.setName('mot').setDescription('Mot').setRequired(true)).addIntegerOption(o => o.setName('nombre').setDescription('Messages à scanner').setMinValue(1).setMaxValue(500).setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName('xp').setDescription('Affiche l’XP.').addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(false)),
  new SlashCommandBuilder().setName('leaderboard').setDescription('Affiche le leaderboard.').addStringOption(o => o.setName('type').setDescription('Type').addChoices({name:'XP semaine', value:'weeklyXp'}, {name:'XP mois', value:'monthlyXp'}, {name:'XP total', value:'xp'}, {name:'Messages', value:'messages'}, {name:'Vocal', value:'voiceMs'}, {name:'Invites', value:'invites'}).setRequired(false)),
  new SlashCommandBuilder().setName('xp_channel').setDescription('Choisit le salon d’annonce XP.').addChannelOption(o => o.setName('salon').setDescription('Salon').addChannelTypes(ChannelType.GuildText).setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('weekly_reset').setDescription('Reset manuel du leaderboard semaine.').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('monthly_announce').setDescription('Annonce manuelle du top mensuel.').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('trigger_add').setDescription('Ajoute un trigger.').addStringOption(o => o.setName('mot').setDescription('Mot').setRequired(true)).addStringOption(o => o.setName('action').setDescription('Action').addChoices({name:'Prévenir', value:'alert'}, {name:'Supprimer', value:'delete'}, {name:'Warn', value:'warn'}, {name:'Timeout 5 min', value:'timeout_5m'}, {name:'Timeout 1 h', value:'timeout_1h'}).setRequired(true)).addIntegerOption(o => o.setName('limite').setDescription('Nombre avant action').setMinValue(1).setMaxValue(50).setRequired(false)).setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName('trigger_list').setDescription('Liste les triggers.'),
  new SlashCommandBuilder().setName('trigger_remove').setDescription('Supprime un trigger.').addStringOption(o => o.setName('id').setDescription('ID').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName('trigger_toggle').setDescription('Active/désactive un trigger.').addStringOption(o => o.setName('id').setDescription('ID').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName('video').setDescription('Envoie une vidéo dans l’overlay OBS.').addStringOption(o => o.setName('lien').setDescription('Lien vidéo').setRequired(true)),
  new SlashCommandBuilder().setName('video_allow').setDescription('Autorise /video.').addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('video_deny').setDescription('Retire /video.').addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('video_clear').setDescription('Efface la vidéo actuelle.').setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder().setName('overlay_url').setDescription('Donne l’URL overlay OBS.'),
  new SlashCommandBuilder().setName('valo_news').setDescription('Configure les annonces VALORANT jeu uniquement.').addChannelOption(o => o.setName('salon').setDescription('Salon').addChannelTypes(ChannelType.GuildText).setRequired(true)).addBooleanOption(o => o.setName('actif').setDescription('Activer').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('valo_test').setDescription('Teste l’annonce VALORANT.').setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('bot_user_add').setDescription('Autorise un membre aux commandes.').addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('bot_user_remove').setDescription('Retire un membre autorisé.').addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('bot_role_add').setDescription('Autorise un rôle aux commandes.').addRoleOption(o => o.setName('role').setDescription('Rôle').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('bot_role_remove').setDescription('Retire un rôle autorisé.').addRoleOption(o => o.setName('role').setDescription('Rôle').setRequired(true)).setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder().setName('bot_permissions').setDescription('Affiche les permissions du bot.')
].map(c => c.toJSON());

async function registerCommands() {
  if (!process.env.DISCORD_TOKEN || !process.env.CLIENT_ID || !process.env.GUILD_ID) throw new Error('Variables manquantes: DISCORD_TOKEN, CLIENT_ID ou GUILD_ID');
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  console.log('🚀 Enregistrement des commandes slash...');
  await rest.put(Routes.applicationGuildCommands(process.env.CLIENT_ID, process.env.GUILD_ID), { body: commands });
  console.log('✅ Commandes slash enregistrées.');
}

function valorantArticleAllowed(title, url, db) {
  const combined = `${title} ${url}`.toLowerCase();
  const isGameUpdateUrl = url.includes('/fr-fr/news/game-updates/') || url.includes('/en-us/news/game-updates/');
  const allow = db.valorant.filters.allow || [];
  const block = db.valorant.filters.block || [];
  const isAllowed = allow.some(w => combined.includes(String(w).toLowerCase()));
  const isBlocked = block.some(w => combined.includes(String(w).toLowerCase()));
  return isGameUpdateUrl && isAllowed && !isBlocked;
}

async function fetchLatestValorantNews() {
  const db = loadDb();
  const url = db.valorant.sourceUrl || VALORANT_GAME_UPDATES_URL;
  const response = await axios.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 PoliceBot' }, timeout: 15000 });
  const $ = cheerio.load(response.data);
  const links = [];
  $('a').each((_, el) => {
    const href = $(el).attr('href');
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    if (!href || !text) return;
    const full = href.startsWith('http') ? href : `https://playvalorant.com${href}`;
    if (!valorantArticleAllowed(text, full, db)) return;
    links.push({ title: text.slice(0, 200), url: full });
  });
  const unique = links.filter((item, i, arr) => arr.findIndex(x => x.url === item.url) === i);
  return unique[0] || null;
}

async function postValorantNews(force = false) {
  const db = loadDb();
  if (!db.valorant.enabled && !force) return;
  if (!db.valorant.channelId) return;
  const latest = await fetchLatestValorantNews();
  if (!latest) return;
  if (!force && latest.url === db.valorant.lastPostedUrl) return;
  const channel = await client.channels.fetch(db.valorant.channelId).catch(() => null);
  if (!channel) return;
  const embed = new EmbedBuilder()
    .setTitle(`📰 ${latest.title}`)
    .setDescription('Info VALORANT liée au jeu uniquement : patch, skins, Night Market, rotation de cartes, agents, modes ou corrections.')
    .setURL(latest.url)
    .addFields({ name: 'Source officielle', value: `[Riot Games - Mises à jour du jeu](${latest.url})` })
    .setTimestamp();
  await channel.send({ embeds: [embed] });
  db.valorant.lastPostedUrl = latest.url;
  saveDb(db);
}

async function announceMonthlyTop() {
  const db = loadDb();
  const top = Object.values(db.users).sort((a,b)=>(b.monthlyXp||0)-(a.monthlyXp||0)).slice(0,3);
  if (!top.length || !db.settings.xpChannelId) return;
  const channel = await client.channels.fetch(db.settings.xpChannelId).catch(() => null);
  if (!channel) return;
  const medals = ['🥇','🥈','🥉'];
  await channel.send(`🎉 **Classement mensuel terminé !**\n\n${top.map((u,i)=>`${medals[i]} GG <@${u.id}> — **${Math.floor(u.monthlyXp||0)} XP**`).join('\n')}\n\nGG au top 1, 2 et 3 !`);
}
function resetWeeklyLeaderboard() {
  const db = loadDb();
  Object.values(db.users).forEach(u => { u.weeklyXp = 0; u.weeklyMessages = 0; u.weeklyVoiceMs = 0; });
  saveDb(db);
}
function resetMonthlyLeaderboard() {
  const db = loadDb();
  Object.values(db.users).forEach(u => { u.monthlyXp = 0; u.monthlyMessages = 0; u.monthlyVoiceMs = 0; });
  saveDb(db);
}

async function refreshInviteCache(guild) {
  try {
    const invites = await guild.invites.fetch();
    const db = loadDb();
    db.invites.cache[guild.id] = {};
    invites.forEach(inv => db.invites.cache[guild.id][inv.code] = { code: inv.code, uses: inv.uses || 0, inviterId: inv.inviter?.id || null, inviterTag: inv.inviter?.tag || null });
    saveDb(db);
  } catch (e) { logEvent('INVITE_CACHE_ERROR', { error: e.message }); }
}

client.once('ready', async () => {
  console.log('=================================');
  console.log('✅ BOT CONNECTÉ À DISCORD');
  console.log(`🤖 Bot : ${client.user.tag}`);
  console.log('=================================');
  logEvent('BOT_CONNECTED', { bot: client.user.tag, botId: client.user.id });
  const guild = await client.guilds.fetch(process.env.GUILD_ID).catch(() => null);
  if (guild) await refreshInviteCache(guild);
  cron.schedule('*/30 * * * *', () => postValorantNews(false).catch(e => logEvent('VALORANT_CRON_ERROR', { error: e.message })), { timezone: process.env.TZ || 'Europe/Paris' });
  cron.schedule('0 0 * * 0', resetWeeklyLeaderboard, { timezone: process.env.TZ || 'Europe/Paris' });
  cron.schedule('0 0 1 * *', async () => { await announceMonthlyTop(); resetMonthlyLeaderboard(); }, { timezone: process.env.TZ || 'Europe/Paris' });
  startWebServer();
});

client.on('messageCreate', async message => {
  if (!message.guild || message.author.bot) return;
  const db = loadDb();
  const user = ensureUser(db, message.author.id, message.author.tag);
  user.messages++; user.weeklyMessages++; user.monthlyMessages++;
  user.xp += 10; user.weeklyXp += 10; user.monthlyXp += 10; user.lastActivity = new Date().toISOString();
  const content = message.content.toLowerCase();
  for (const trigger of db.triggers.filter(t => t.enabled !== false)) {
    if (!content.includes(String(trigger.word).toLowerCase())) continue;
    user.triggerHits[trigger.id] = (user.triggerHits[trigger.id] || 0) + 1;
    if (user.triggerHits[trigger.id] >= (trigger.limit || 1)) {
      if (trigger.action === 'alert') await message.channel.send(`⚠️ Trigger détecté pour ${message.author}. Mot : **${trigger.word}**`).catch(()=>null);
      if (['delete','warn','timeout_5m','timeout_1h'].includes(trigger.action)) await message.delete().catch(()=>null);
      if (trigger.action === 'warn') { user.warnings++; await message.channel.send(`⚠️ ${message.author}, avertissement.`).catch(()=>null); }
      if (trigger.action === 'timeout_5m') await message.member.timeout(5*60*1000, `Trigger: ${trigger.word}`).catch(()=>null);
      if (trigger.action === 'timeout_1h') await message.member.timeout(60*60*1000, `Trigger: ${trigger.word}`).catch(()=>null);
    }
    break;
  }
  saveDb(db);
});

client.on('voiceStateUpdate', (oldState, newState) => {
  const db = loadDb();
  const member = newState.member || oldState.member;
  if (!member || member.user.bot) return;
  const user = ensureUser(db, member.id, member.user.tag);
  const now = Date.now();
  if (!oldState.channelId && newState.channelId) user.voiceJoinAt = now;
  if (oldState.channelId && !newState.channelId && user.voiceJoinAt) {
    const diff = now - user.voiceJoinAt;
    const xp = Math.floor(diff / 60000) * 5;
    user.voiceMs += diff; user.weeklyVoiceMs += diff; user.monthlyVoiceMs += diff;
    user.xp += xp; user.weeklyXp += xp; user.monthlyXp += xp;
    user.voiceJoinAt = null;
  }
  if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) user.voiceJoinAt = now;
  saveDb(db);
});

client.on('guildMemberAdd', async member => {
  try {
    const oldDb = loadDb();
    const oldCache = oldDb.invites.cache[member.guild.id] || {};
    const invites = await member.guild.invites.fetch();
    let used = null;
    invites.forEach(inv => { const old = oldCache[inv.code]; if (old && (inv.uses || 0) > old.uses) used = { code: inv.code, inviterId: inv.inviter?.id || null, inviterTag: inv.inviter?.tag || null }; });
    const db = loadDb();
    const joined = ensureUser(db, member.id, member.user.tag);
    if (used?.inviterId) { joined.invitedBy = used.inviterId; ensureUser(db, used.inviterId, used.inviterTag || 'unknown').invites++; db.invites.joins[member.id] = used; }
    saveDb(db); await refreshInviteCache(member.guild);
  } catch (e) { logEvent('INVITE_TRACK_ERROR', { error: e.message }); }
});
client.on('inviteCreate', inv => refreshInviteCache(inv.guild).catch(()=>null));
client.on('inviteDelete', inv => refreshInviteCache(inv.guild).catch(()=>null));

client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;
  try {
    const command = interaction.commandName;
    const publicCommands = ['ntm','xp','leaderboard','overlay_url'];
    if (!publicCommands.includes(command) && !memberCanUse(interaction.member)) return replySafe(interaction, { content: '❌ Tu n’as pas la permission.', ephemeral: true });
    const db = loadDb();

    if (command === 'ntm') return replySafe(interaction, { embeds: [new EmbedBuilder().setTitle('✅ Bot fonctionnel').addFields({ name:'Ping', value:`${client.ws.ping} ms`, inline:true }, { name:'Uptime', value:`${Math.floor(process.uptime()/60)} min`, inline:true }, { name:'Utilisateurs', value:`${Object.keys(db.users).length}`, inline:true }, { name:'Triggers actifs', value:`${db.triggers.filter(t=>t.enabled!==false).length}`, inline:true }, { name:'Source VALORANT', value: db.valorant.sourceUrl, inline:false }, { name:'Dernière erreur', value: db.logs.lastError ? `\`${db.logs.lastError.type}\`` : 'Aucune', inline:false }).setTimestamp()], ephemeral: true });
    if (command === 'clear') { await interaction.deferReply({ephemeral:true}); const n = interaction.options.getInteger('nombre'); const msgs = await interaction.channel.messages.fetch({limit:n}); const del = await interaction.channel.bulkDelete(msgs, true); return interaction.editReply(`✅ ${del.size} messages supprimés.`); }
    if (command === 'clear_user') { await interaction.deferReply({ephemeral:true}); const target = interaction.options.getUser('membre'); const n = interaction.options.getInteger('nombre'); const msgs = await interaction.channel.messages.fetch({limit:n}); const del = await interaction.channel.bulkDelete(msgs.filter(m=>m.author.id===target.id), true); return interaction.editReply(`✅ ${del.size} messages de ${target.tag} supprimés.`); }
    if (command === 'clear_word') { await interaction.deferReply({ephemeral:true}); const mot = interaction.options.getString('mot').toLowerCase(); const n = interaction.options.getInteger('nombre'); const msgs = await interaction.channel.messages.fetch({limit:n}); const del = await interaction.channel.bulkDelete(msgs.filter(m=>m.content.toLowerCase().includes(mot)), true); return interaction.editReply(`✅ ${del.size} messages supprimés.`); }
    if (command === 'xp') { const target = interaction.options.getUser('membre') || interaction.user; const u = ensureUser(db, target.id, target.tag); saveDb(db); return replySafe(interaction, { embeds: [new EmbedBuilder().setTitle(`XP de ${target.username}`).addFields({name:'XP total',value:`${Math.floor(u.xp)}`,inline:true},{name:'XP semaine',value:`${Math.floor(u.weeklyXp)}`,inline:true},{name:'XP mois',value:`${Math.floor(u.monthlyXp)}`,inline:true},{name:'Messages',value:`${u.messages}`,inline:true},{name:'Vocal',value:formatMs(u.voiceMs),inline:true},{name:'Invites',value:`${u.invites}`,inline:true})] }); }
    if (command === 'leaderboard') { const type = interaction.options.getString('type') || 'weeklyXp'; const top = Object.values(db.users).sort((a,b)=>(b[type]||0)-(a[type]||0)).slice(0,10); return replySafe(interaction, { embeds: [new EmbedBuilder().setTitle(`🏆 Leaderboard ${type}`).setDescription(top.map((u,i)=>`**${i+1}.** <@${u.id}> — ${type.includes('voice') ? formatMs(u[type]) : Math.floor(u[type]||0)}`).join('\n') || 'Aucune donnée.')] }); }
    if (command === 'xp_channel') { const c = interaction.options.getChannel('salon'); db.settings.xpChannelId = c.id; saveDb(db); return replySafe(interaction,{content:`✅ Salon XP: ${c}`, ephemeral:true}); }
    if (command === 'weekly_reset') { resetWeeklyLeaderboard(); return replySafe(interaction,{content:'✅ Reset semaine fait.', ephemeral:true}); }
    if (command === 'monthly_announce') { await announceMonthlyTop(); return replySafe(interaction,{content:'✅ Top mensuel annoncé.', ephemeral:true}); }
    if (command === 'trigger_add') { const t = { id:`trg_${Date.now()}`, word: interaction.options.getString('mot'), action: interaction.options.getString('action'), limit: interaction.options.getInteger('limite') || 1, enabled:true }; db.triggers.push(t); saveDb(db); return replySafe(interaction,{content:`✅ Trigger ajouté: \`${t.id}\``, ephemeral:true}); }
    if (command === 'trigger_list') return replySafe(interaction,{content: db.triggers.map(t=>`\`${t.id}\` — **${t.word}** → ${t.action}, limite ${t.limit}, ${t.enabled===false?'désactivé':'actif'}`).join('\n') || 'Aucun trigger.', ephemeral:true});
    if (command === 'trigger_remove') { const id = interaction.options.getString('id'); db.triggers = db.triggers.filter(t=>t.id!==id); saveDb(db); return replySafe(interaction,{content:`✅ Trigger supprimé: ${id}`, ephemeral:true}); }
    if (command === 'trigger_toggle') { const id = interaction.options.getString('id'); const t = db.triggers.find(x=>x.id===id); if(!t) return replySafe(interaction,{content:'❌ Introuvable.', ephemeral:true}); t.enabled = t.enabled === false; saveDb(db); return replySafe(interaction,{content:`✅ ${t.enabled?'Activé':'Désactivé'}.`, ephemeral:true}); }
    if (command === 'video') { const url = interaction.options.getString('lien'); const allowed = db.video.allowedUsers.includes(interaction.user.id) || (isAdmin(interaction.user.id) && db.video.adminsCanUse); if(!db.video.enabled || !allowed) return replySafe(interaction,{content:'❌ Pas autorisé.', ephemeral:true}); const domain = normalizeUrlDomain(url); const domainOk = db.video.allowedDomains.some(d => domain === d || domain?.endsWith(`.${d}`)); if(!domainOk) return replySafe(interaction,{content:`❌ Domaine non autorisé: ${db.video.allowedDomains.join(', ')}`, ephemeral:true}); db.video.current = { id:crypto.randomBytes(8).toString('hex'), url, embedUrl:toEmbedUrl(url), author:interaction.user.tag, authorId:interaction.user.id, createdAt:Date.now(), expiresAt:Date.now()+(db.video.durationSeconds||120)*1000 }; saveDb(db); return replySafe(interaction,{content:'✅ Vidéo envoyée.', ephemeral:true}); }
    if (command === 'video_allow') { const t = interaction.options.getUser('membre'); if(!db.video.allowedUsers.includes(t.id)) db.video.allowedUsers.push(t.id); saveDb(db); return replySafe(interaction,{content:`✅ ${t.tag} autorisé.`, ephemeral:true}); }
    if (command === 'video_deny') { const t = interaction.options.getUser('membre'); db.video.allowedUsers = db.video.allowedUsers.filter(id=>id!==t.id); saveDb(db); return replySafe(interaction,{content:`✅ ${t.tag} retiré.`, ephemeral:true}); }
    if (command === 'video_clear') { db.video.current = null; saveDb(db); return replySafe(interaction,{content:'✅ Vidéo effacée.', ephemeral:true}); }
    if (command === 'overlay_url') return replySafe(interaction,{content:`🎥 URL overlay OBS:\n${getPublicUrl()}/overlay/video?key=${db.video.overlayKey}`, ephemeral:true});
    if (command === 'valo_news') { const c = interaction.options.getChannel('salon'); db.valorant.channelId = c.id; db.valorant.enabled = interaction.options.getBoolean('actif'); db.valorant.sourceUrl = VALORANT_GAME_UPDATES_URL; saveDb(db); return replySafe(interaction,{content:`✅ Actus jeu VALORANT ${db.valorant.enabled?'activées':'désactivées'} dans ${c}.`, ephemeral:true}); }
    if (command === 'valo_test') { await postValorantNews(true); return replySafe(interaction,{content:'✅ Test VALORANT envoyé.', ephemeral:true}); }
    if (command === 'bot_user_add') { const t = interaction.options.getUser('membre'); if(!db.permissions.users.includes(t.id)) db.permissions.users.push(t.id); saveDb(db); return replySafe(interaction,{content:`✅ ${t.tag} autorisé.`, ephemeral:true}); }
    if (command === 'bot_user_remove') { const t = interaction.options.getUser('membre'); db.permissions.users = db.permissions.users.filter(id=>id!==t.id); saveDb(db); return replySafe(interaction,{content:`✅ ${t.tag} retiré.`, ephemeral:true}); }
    if (command === 'bot_role_add') { const r = interaction.options.getRole('role'); if(!db.permissions.roles.includes(r.id)) db.permissions.roles.push(r.id); saveDb(db); return replySafe(interaction,{content:`✅ Rôle ${r} autorisé.`, ephemeral:true}); }
    if (command === 'bot_role_remove') { const r = interaction.options.getRole('role'); db.permissions.roles = db.permissions.roles.filter(id=>id!==r.id); saveDb(db); return replySafe(interaction,{content:`✅ Rôle ${r} retiré.`, ephemeral:true}); }
    if (command === 'bot_permissions') return replySafe(interaction,{content:`👤 Utilisateurs:\n${db.permissions.users.map(id=>`<@${id}>`).join('\n') || 'Aucun'}\n\n🎭 Rôles:\n${db.permissions.roles.map(id=>`<@&${id}>`).join('\n') || 'Aucun'}`, ephemeral:true});
  } catch (e) { logEvent('COMMAND_ERROR', { command: interaction.commandName, error: e.message, stack: e.stack }); return replySafe(interaction, { content: '❌ Erreur. Regarde Railway logs.', ephemeral: true }); }
});

function requirePanelAuth(req, res, next) { if (req.session?.ok) return next(); return res.redirect('/login'); }
function startWebServer() {
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());
  app.use(session({ secret: process.env.SESSION_SECRET || 'change-moi', resave: false, saveUninitialized: false }));

  app.get('/login', (req,res)=>res.send(`<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:Arial;background:#0f172a;color:white;display:flex;height:100vh;align-items:center;justify-content:center}.box{background:#1e293b;padding:30px;border-radius:14px;width:360px}input,button{width:100%;padding:12px;margin-top:12px;border-radius:8px;border:0}button{background:#5865f2;color:white;font-weight:bold}</style></head><body><form class="box" method="POST" action="/login"><h1>Panel Police Bot</h1><input type="password" name="code" placeholder="Code admin" required><button>Entrer</button></form></body></html>`));
  app.post('/login', (req,res)=>{ if(req.body.code === process.env.ADMIN_CODE){ req.session.ok = true; return res.redirect('/'); } return res.status(403).send('Code incorrect.'); });
  app.get('/logout', (req,res)=>req.session.destroy(()=>res.redirect('/login')));

  app.get('/', requirePanelAuth, (req,res)=>{
    const db = loadDb();
    const overlayUrl = `${getPublicUrl(req)}/overlay/video?key=${db.video.overlayKey}`;
    const top = Object.values(db.users).sort((a,b)=>(b.weeklyXp||0)-(a.weeklyXp||0)).slice(0,10);
    res.send(`<!doctype html><html><head><meta charset="utf-8"><title>Police Bot</title><style>body{margin:0;background:#0f172a;color:#e5e7eb;font-family:Arial}main{max-width:1200px;margin:auto;padding:30px}.card{background:#1e293b;padding:20px;border-radius:14px;margin-bottom:20px}input,select,button{padding:10px;margin:5px 0;border-radius:8px;border:0}button{background:#5865f2;color:white;font-weight:bold}.danger{background:#dc2626}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:20px}code{background:#020617;padding:8px;border-radius:6px;display:block;word-break:break-all}table{width:100%;border-collapse:collapse}td,th{border-bottom:1px solid #334155;padding:8px;text-align:left}</style></head><body><main>
      <h1>Police Bot Panel</h1><p><a href="/logout" style="color:white">Déconnexion</a></p>
      <div class="card"><h2>URL Overlay OBS</h2><code>${safeHtml(overlayUrl)}</code></div>
      <div class="grid">
        <div class="card"><h2>Vidéo OBS/Twitch</h2><form method="POST" action="/panel/video/settings"><label><input type="checkbox" name="enabled" ${db.video.enabled?'checked':''}> Activer /video</label><br><label><input type="checkbox" name="adminsCanUse" ${db.video.adminsCanUse?'checked':''}> Admins peuvent utiliser /video</label><br><input name="durationSeconds" type="number" value="${db.video.durationSeconds}"><input name="allowedDomains" value="${safeHtml(db.video.allowedDomains.join(','))}"><button>Enregistrer</button></form><form method="POST" action="/panel/video/send"><input name="url" placeholder="Lien vidéo"><button>Envoyer vidéo</button></form><form method="POST" action="/panel/video/clear"><button class="danger">Effacer vidéo</button></form><form method="POST" action="/panel/video/newkey"><button>Nouvelle clé overlay</button></form></div>
        <div class="card"><h2>Triggers</h2><form method="POST" action="/panel/triggers/add"><input name="word" placeholder="Mot trigger" required><select name="action"><option value="alert">Prévenir</option><option value="delete">Supprimer</option><option value="warn">Warn</option><option value="timeout_5m">Timeout 5 min</option><option value="timeout_1h">Timeout 1 h</option></select><input name="limit" type="number" value="1" min="1"><button>Ajouter</button></form>${db.triggers.map(t=>`<form method="POST" action="/panel/triggers/remove"><input type="hidden" name="id" value="${safeHtml(t.id)}"><b>${safeHtml(t.word)}</b> — ${safeHtml(t.action)} — limite ${safeHtml(t.limit)} <button class="danger">Supprimer</button></form>`).join('') || '<p>Aucun trigger.</p>'}</div>
        <div class="card"><h2>Actus VALORANT jeu uniquement</h2><p>Source forcée: <code>${VALORANT_GAME_UPDATES_URL}</code></p><form method="POST" action="/panel/valo/settings"><label><input type="checkbox" name="enabled" ${db.valorant.enabled?'checked':''}> Activer</label><br><input name="channelId" value="${safeHtml(db.valorant.channelId||'')}" placeholder="ID salon Discord"><button>Enregistrer</button></form><form method="POST" action="/panel/valo/test"><button>Tester annonce</button></form></div>
        <div class="card"><h2>XP</h2><form method="POST" action="/panel/xp/channel"><input name="channelId" value="${safeHtml(db.settings.xpChannelId||'')}" placeholder="ID salon annonce XP"><button>Enregistrer salon XP</button></form><form method="POST" action="/panel/xp/weekly-reset"><button class="danger">Reset semaine</button></form><form method="POST" action="/panel/xp/monthly-announce"><button>Annoncer top mensuel</button></form></div>
      </div>
      <div class="card"><h2>Leaderboard semaine</h2><table><tr><th>#</th><th>Pseudo</th><th>XP</th><th>Messages</th><th>Vocal</th></tr>${top.map((u,i)=>`<tr><td>${i+1}</td><td>${safeHtml(u.username)}</td><td>${Math.floor(u.weeklyXp||0)}</td><td>${u.weeklyMessages||0}</td><td>${formatMs(u.weeklyVoiceMs||0)}</td></tr>`).join('')}</table></div>
    </main></body></html>`);
  });

  app.post('/panel/video/settings', requirePanelAuth, (req,res)=>{ const db=loadDb(); db.video.enabled=req.body.enabled==='on'; db.video.adminsCanUse=req.body.adminsCanUse==='on'; db.video.durationSeconds=Number(req.body.durationSeconds)||120; db.video.allowedDomains=String(req.body.allowedDomains||'youtube.com,youtu.be,twitch.tv').split(',').map(x=>x.trim().replace(/^www\./,'').toLowerCase()).filter(Boolean); saveDb(db); res.redirect('/'); });
  app.post('/panel/video/send', requirePanelAuth, (req,res)=>{ const db=loadDb(); const url=req.body.url; db.video.current={id:crypto.randomBytes(8).toString('hex'), url, embedUrl:toEmbedUrl(url), author:'panel', createdAt:Date.now(), expiresAt:Date.now()+(db.video.durationSeconds||120)*1000}; saveDb(db); res.redirect('/'); });
  app.post('/panel/video/clear', requirePanelAuth, (req,res)=>{ const db=loadDb(); db.video.current=null; saveDb(db); res.redirect('/'); });
  app.post('/panel/video/newkey', requirePanelAuth, (req,res)=>{ const db=loadDb(); db.video.overlayKey=crypto.randomBytes(16).toString('hex'); saveDb(db); res.redirect('/'); });
  app.post('/panel/triggers/add', requirePanelAuth, (req,res)=>{ const db=loadDb(); db.triggers.push({id:`trg_${Date.now()}`, word:req.body.word, action:req.body.action, limit:Number(req.body.limit)||1, enabled:true}); saveDb(db); res.redirect('/'); });
  app.post('/panel/triggers/remove', requirePanelAuth, (req,res)=>{ const db=loadDb(); db.triggers=db.triggers.filter(t=>t.id!==req.body.id); saveDb(db); res.redirect('/'); });
  app.post('/panel/valo/settings', requirePanelAuth, (req,res)=>{ const db=loadDb(); db.valorant.enabled=req.body.enabled==='on'; db.valorant.channelId=req.body.channelId||null; db.valorant.sourceUrl=VALORANT_GAME_UPDATES_URL; db.valorant.onlyGameUpdates=true; saveDb(db); res.redirect('/'); });
  app.post('/panel/valo/test', requirePanelAuth, async (req,res)=>{ await postValorantNews(true).catch(e=>logEvent('PANEL_VALO_TEST_ERROR',{error:e.message})); res.redirect('/'); });
  app.post('/panel/xp/channel', requirePanelAuth, (req,res)=>{ const db=loadDb(); db.settings.xpChannelId=req.body.channelId||null; saveDb(db); res.redirect('/'); });
  app.post('/panel/xp/weekly-reset', requirePanelAuth, (req,res)=>{ resetWeeklyLeaderboard(); res.redirect('/'); });
  app.post('/panel/xp/monthly-announce', requirePanelAuth, async (req,res)=>{ await announceMonthlyTop(); res.redirect('/'); });

  app.get('/api/video/current', (req,res)=>{ const db=loadDb(); if(!db.video?.current) return res.json({id:null,url:null,embedUrl:null}); const cur=db.video.current; if(cur.expiresAt && Date.now()>cur.expiresAt){ db.video.current=null; saveDb(db); return res.json({id:null,url:null,embedUrl:null}); } return res.json({id:cur.id,url:cur.url,embedUrl:cur.embedUrl||cur.url,author:cur.author||null,createdAt:cur.createdAt||null}); });
  app.get('/overlay/video', (req,res)=>{ const db=loadDb(); if(db.video.overlayKey && req.query.key !== db.video.overlayKey) return res.status(403).send('Clé overlay invalide.'); res.send(`<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden}#videoFrame{width:100vw;height:100vh;border:0;display:none;background:transparent}#empty{width:100vw;height:100vh;display:none;background:transparent}</style></head><body><iframe id="videoFrame" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe><div id="empty"></div><script>const iframe=document.getElementById('videoFrame');const empty=document.getElementById('empty');let currentVideoId=null;async function checkVideo(){try{const r=await fetch('/api/video/current');const data=await r.json();if(!data||!data.url||!data.id){if(currentVideoId!==null){currentVideoId=null;iframe.src='';iframe.style.display='none';empty.style.display='block'}return}if(data.id!==currentVideoId){currentVideoId=data.id;iframe.src=data.embedUrl||data.url;iframe.style.display='block';empty.style.display='none'}}catch(e){console.error(e)}}checkVideo();setInterval(checkVideo,2000);</script></body></html>`); });

  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`🌐 Panel web lancé sur le port ${PORT}`));
}

client.on('error', e => logEvent('DISCORD_CLIENT_ERROR', { error: e.message, stack: e.stack }));
client.on('shardError', e => logEvent('DISCORD_SHARD_ERROR', { error: e.message, stack: e.stack }));

(async () => {
  try {
    if (process.argv.includes('--register-only')) { await registerCommands(); process.exit(0); }
    await registerCommands();
    console.log('🚀 Tentative de connexion à Discord...');
    await client.login(process.env.DISCORD_TOKEN);
  } catch (e) {
    console.error('❌ ERREUR START:', e);
    logEvent('START_FAILED', { error: e.message, stack: e.stack });
    process.exit(1);
  }
})();
