require("dotenv").config();

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const session = require("express-session");
const axios = require("axios");
const cheerio = require("cheerio");
const cron = require("node-cron");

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
} = require("discord.js");

const DATA_DIR = path.join(__dirname, "data");
const LOG_DIR = path.join(__dirname, "logs");
const DB_FILE = path.join(DATA_DIR, "db.json");
const LOG_FILE = path.join(LOG_DIR, "bot.log");

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

function defaultDb() {
  return {
    settings: {
      xpChannelId: null,
      publicUrl: process.env.PUBLIC_URL || "",
      weeklyResetDay: "sunday",
      timezone: process.env.TZ || "Europe/Paris"
    },
    permissions: {
      roles: [],
      users: []
    },
    users: {},
    triggers: [],
    video: {
      enabled: true,
      overlayKey: crypto.randomBytes(16).toString("hex"),
      allowedUsers: [],
      allowedDomains: ["youtube.com", "youtu.be", "twitch.tv"],
      durationSeconds: 120,
      adminsCanUse: true,
      current: null
    },
    valorant: {
      enabled: false,
      channelId: null,
      sourceUrl: "https://playvalorant.com/fr-fr/news/",
      lastPostedUrl: null
    },
    invites: {
      cache: {},
      joins: {}
    },
    logs: {
      lastError: null
    }
  };
}

function loadDb() {
  if (!fs.existsSync(DB_FILE)) {
    const db = defaultDb();
    saveDb(db);
    return db;
  }

  try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    const merged = {
      ...defaultDb(),
      ...db,
      settings: { ...defaultDb().settings, ...(db.settings || {}) },
      permissions: { ...defaultDb().permissions, ...(db.permissions || {}) },
      video: { ...defaultDb().video, ...(db.video || {}) },
      valorant: { ...defaultDb().valorant, ...(db.valorant || {}) },
      invites: { ...defaultDb().invites, ...(db.invites || {}) },
      logs: { ...defaultDb().logs, ...(db.logs || {}) }
    };

    if (!merged.video.overlayKey) {
      merged.video.overlayKey = crypto.randomBytes(16).toString("hex");
    }

    return merged;
  } catch (error) {
    console.error("DB cassée, création d’une nouvelle DB :", error);
    const db = defaultDb();
    saveDb(db);
    return db;
  }
}

function saveDb(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

function logEvent(type, data = {}) {
  const line = {
    date: new Date().toISOString(),
    type,
    ...data
  };

  fs.appendFileSync(LOG_FILE, JSON.stringify(line) + "\n");

  if (type.includes("ERROR") || type.includes("FAILED")) {
    const db = loadDb();
    db.logs.lastError = line;
    saveDb(db);
  }

  console.log(`[${type}]`, data);
}

function ensureUser(db, userId, username = "unknown") {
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

function getAdminIds() {
  return String(process.env.ADMIN_IDS || "")
    .split(",")
    .map(x => x.trim())
    .filter(Boolean);
}

function isAdmin(userId) {
  return getAdminIds().includes(userId);
}

function memberCanUse(member) {
  if (!member) return false;
  const db = loadDb();

  if (isAdmin(member.id)) return true;
  if (db.permissions.users.includes(member.id)) return true;

  for (const roleId of db.permissions.roles) {
    if (member.roles.cache.has(roleId)) return true;
  }

  return false;
}

function formatMs(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  return `${h}h ${m}m`;
}

function getPublicUrl(req = null) {
  const db = loadDb();

  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, "");
  if (db.settings.publicUrl) return db.settings.publicUrl.replace(/\/$/, "");

  if (req) {
    return `${req.protocol}://${req.get("host")}`;
  }

  return "https://police-1-production.up.railway.app";
}

function normalizeUrlDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

function toEmbedUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "").toLowerCase();

    if (host === "youtube.com" && u.searchParams.get("v")) {
      return `https://www.youtube.com/embed/${u.searchParams.get("v")}?autoplay=1`;
    }

    if (host === "youtu.be") {
      const id = u.pathname.replace("/", "");
      return `https://www.youtube.com/embed/${id}?autoplay=1`;
    }

    if (host === "twitch.tv") {
      const channel = u.pathname.split("/").filter(Boolean)[0];
      return `https://player.twitch.tv/?channel=${channel}&parent=${process.env.RAILWAY_PUBLIC_DOMAIN || "localhost"}&autoplay=true`;
    }

    return url;
  } catch {
    return url;
  }
}

function safeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function replySafe(interaction, payload) {
  try {
    if (interaction.deferred || interaction.replied) {
      return await interaction.editReply(payload);
    }

    return await interaction.reply(payload);
  } catch (error) {
    console.error("Erreur reply interaction :", error);
  }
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
  new SlashCommandBuilder()
    .setName("ntm")
    .setDescription("Vérifie si le bot est fonctionnel."),

  new SlashCommandBuilder()
    .setName("clear")
    .setDescription("Supprime les derniers messages du salon.")
    .addIntegerOption(o =>
      o.setName("nombre")
        .setDescription("Nombre de messages à supprimer")
        .setMinValue(1)
        .setMaxValue(100)
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName("clear_user")
    .setDescription("Supprime les messages récents d’un membre.")
    .addUserOption(o =>
      o.setName("membre")
        .setDescription("Membre ciblé")
        .setRequired(true)
    )
    .addIntegerOption(o =>
      o.setName("nombre")
        .setDescription("Nombre de messages à scanner")
        .setMinValue(1)
        .setMaxValue(500)
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName("clear_word")
    .setDescription("Supprime les messages contenant un mot.")
    .addStringOption(o =>
      o.setName("mot")
        .setDescription("Mot à chercher")
        .setRequired(true)
    )
    .addIntegerOption(o =>
      o.setName("nombre")
        .setDescription("Nombre de messages à scanner")
        .setMinValue(1)
        .setMaxValue(500)
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName("xp")
    .setDescription("Affiche ton XP ou celui d’un membre.")
    .addUserOption(o =>
      o.setName("membre")
        .setDescription("Membre")
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName("leaderboard")
    .setDescription("Affiche le leaderboard.")
    .addStringOption(o =>
      o.setName("type")
        .setDescription("Type de leaderboard")
        .addChoices(
          { name: "XP semaine", value: "weeklyXp" },
          { name: "XP mois", value: "monthlyXp" },
          { name: "XP total", value: "xp" },
          { name: "Messages", value: "messages" },
          { name: "Vocal", value: "voiceMs" }
        )
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName("xp_channel")
    .setDescription("Choisit le salon d’annonce XP.")
    .addChannelOption(o =>
      o.setName("salon")
        .setDescription("Salon")
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("weekly_reset")
    .setDescription("Reset manuel du leaderboard semaine.")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("monthly_announce")
    .setDescription("Annonce manuelle du top mensuel.")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("trigger_add")
    .setDescription("Ajoute un mot trigger.")
    .addStringOption(o =>
      o.setName("mot")
        .setDescription("Mot")
        .setRequired(true)
    )
    .addStringOption(o =>
      o.setName("action")
        .setDescription("Action")
        .addChoices(
          { name: "Prévenir seulement", value: "alert" },
          { name: "Supprimer", value: "delete" },
          { name: "Warn", value: "warn" },
          { name: "Timeout 5 min", value: "timeout_5m" },
          { name: "Timeout 1 h", value: "timeout_1h" }
        )
        .setRequired(true)
    )
    .addIntegerOption(o =>
      o.setName("limite")
        .setDescription("Nombre de fois avant action")
        .setMinValue(1)
        .setMaxValue(50)
        .setRequired(false)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName("trigger_list")
    .setDescription("Liste les triggers."),

  new SlashCommandBuilder()
    .setName("trigger_remove")
    .setDescription("Supprime un trigger.")
    .addStringOption(o =>
      o.setName("id")
        .setDescription("ID du trigger")
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName("trigger_toggle")
    .setDescription("Active ou désactive un trigger.")
    .addStringOption(o =>
      o.setName("id")
        .setDescription("ID du trigger")
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName("video")
    .setDescription("Envoie une vidéo dans l’overlay OBS.")
    .addStringOption(o =>
      o.setName("lien")
        .setDescription("Lien vidéo")
        .setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName("video_allow")
    .setDescription("Autorise quelqu’un à utiliser /video.")
    .addUserOption(o =>
      o.setName("membre")
        .setDescription("Membre")
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("video_deny")
    .setDescription("Retire l’autorisation /video.")
    .addUserOption(o =>
      o.setName("membre")
        .setDescription("Membre")
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("video_permissions")
    .setDescription("Liste les gens autorisés à utiliser /video."),

  new SlashCommandBuilder()
    .setName("video_clear")
    .setDescription("Efface la vidéo actuelle.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),

  new SlashCommandBuilder()
    .setName("overlay_url")
    .setDescription("Donne l’URL de l’overlay OBS."),

  new SlashCommandBuilder()
    .setName("valo_news")
    .setDescription("Configure le salon des annonces VALORANT.")
    .addChannelOption(o =>
      o.setName("salon")
        .setDescription("Salon")
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(true)
    )
    .addBooleanOption(o =>
      o.setName("actif")
        .setDescription("Activer ou désactiver")
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("valo_test")
    .setDescription("Teste l’annonce VALORANT.")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("bot_user_add")
    .setDescription("Autorise un membre à utiliser les commandes du bot.")
    .addUserOption(o =>
      o.setName("membre")
        .setDescription("Membre")
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("bot_user_remove")
    .setDescription("Retire un membre autorisé.")
    .addUserOption(o =>
      o.setName("membre")
        .setDescription("Membre")
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("bot_role_add")
    .setDescription("Autorise un rôle à utiliser les commandes du bot.")
    .addRoleOption(o =>
      o.setName("role")
        .setDescription("Rôle")
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("bot_role_remove")
    .setDescription("Retire un rôle autorisé.")
    .addRoleOption(o =>
      o.setName("role")
        .setDescription("Rôle")
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("bot_permissions")
    .setDescription("Affiche les permissions du bot.")
].map(c => c.toJSON());

async function registerCommands() {
  if (!process.env.DISCORD_TOKEN || !process.env.CLIENT_ID || !process.env.GUILD_ID) {
    throw new Error("Variables manquantes : DISCORD_TOKEN, CLIENT_ID ou GUILD_ID.");
  }

  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);

  console.log("🚀 Enregistrement des commandes slash...");

  await rest.put(
    Routes.applicationGuildCommands(process.env.CLIENT_ID, process.env.GUILD_ID),
    { body: commands }
  );

  console.log("✅ Commandes slash enregistrées.");
}

async function fetchLatestValorantNews() {
  const db = loadDb();
  const url = db.valorant.sourceUrl || "https://playvalorant.com/fr-fr/news/";

  const response = await axios.get(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 PoliceBot"
    },
    timeout: 15000
  });

  const $ = cheerio.load(response.data);
  const links = [];

  $("a").each((_, el) => {
    const href = $(el).attr("href");
    const text = $(el).text().replace(/\s+/g, " ").trim();

    if (!href || !text) return;
    if (!href.includes("/news/")) return;

    const full = href.startsWith("http")
      ? href
      : `https://playvalorant.com${href}`;

    links.push({
      title: text.slice(0, 200),
      url: full
    });
  });

  const unique = links.filter((item, index, arr) => {
    return arr.findIndex(x => x.url === item.url) === index;
  });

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
    .setDescription("Nouvelle actu VALORANT.")
    .setURL(latest.url)
    .addFields({ name: "Source", value: `[Riot Games officiel](${latest.url})` })
    .setTimestamp();

  await channel.send({ embeds: [embed] });

  db.valorant.lastPostedUrl = latest.url;
  saveDb(db);

  logEvent("VALORANT_NEWS_POSTED", latest);
}

async function announceMonthlyTop() {
  const db = loadDb();

  const top = Object.values(db.users)
    .sort((a, b) => (b.monthlyXp || 0) - (a.monthlyXp || 0))
    .slice(0, 3);

  if (!top.length) return;

  const channelId = db.settings.xpChannelId;
  if (!channelId) return;

  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel) return;

  const medals = ["🥇", "🥈", "🥉"];

  const lines = top.map((u, i) => {
    return `${medals[i]} GG <@${u.id}> — **${Math.floor(u.monthlyXp || 0)} XP**`;
  });

  await channel.send({
    content: `🎉 **Classement mensuel terminé !**\n\n${lines.join("\n")}\n\nGG au top 1, 2 et 3 !`
  });

  logEvent("MONTHLY_TOP_ANNOUNCED", { top });
}

function resetWeeklyLeaderboard() {
  const db = loadDb();

  for (const user of Object.values(db.users)) {
    user.weeklyXp = 0;
    user.weeklyMessages = 0;
    user.weeklyVoiceMs = 0;
  }

  saveDb(db);
  logEvent("WEEKLY_RESET_DONE");
}

function resetMonthlyLeaderboard() {
  const db = loadDb();

  for (const user of Object.values(db.users)) {
    user.monthlyXp = 0;
    user.monthlyMessages = 0;
    user.monthlyVoiceMs = 0;
  }

  saveDb(db);
  logEvent("MONTHLY_RESET_DONE");
}

async function refreshInviteCache(guild) {
  try {
    const invites = await guild.invites.fetch();
    const db = loadDb();

    db.invites.cache[guild.id] = {};

    invites.forEach(inv => {
      db.invites.cache[guild.id][inv.code] = {
        code: inv.code,
        uses: inv.uses || 0,
        inviterId: inv.inviter?.id || null,
        inviterTag: inv.inviter?.tag || null
      };
    });

    saveDb(db);
  } catch (error) {
    logEvent("INVITE_CACHE_ERROR", { error: error.message });
  }
}

client.once("ready", async () => {
  console.log("=================================");
  console.log("✅ BOT CONNECTÉ À DISCORD");
  console.log(`🤖 Bot : ${client.user.tag}`);
  console.log(`🆔 ID : ${client.user.id}`);
  console.log("=================================");

  logEvent("BOT_CONNECTED", {
    bot: client.user.tag,
    botId: client.user.id
  });

  const guild = await client.guilds.fetch(process.env.GUILD_ID).catch(() => null);
  if (guild) await refreshInviteCache(guild);

  cron.schedule("*/30 * * * *", async () => {
    try {
      await postValorantNews(false);
    } catch (error) {
      logEvent("VALORANT_CRON_ERROR", { error: error.message });
    }
  }, {
    timezone: process.env.TZ || "Europe/Paris"
  });

  cron.schedule("0 0 * * 0", () => {
    resetWeeklyLeaderboard();
  }, {
    timezone: process.env.TZ || "Europe/Paris"
  });

  cron.schedule("0 0 1 * *", async () => {
    await announceMonthlyTop();
    resetMonthlyLeaderboard();
  }, {
    timezone: process.env.TZ || "Europe/Paris"
  });

  startWebServer();
});

client.on("messageCreate", async message => {
  if (!message.guild || message.author.bot) return;

  const db = loadDb();
  const user = ensureUser(db, message.author.id, message.author.tag);

  user.messages += 1;
  user.weeklyMessages += 1;
  user.monthlyMessages += 1;

  user.xp += 10;
  user.weeklyXp += 10;
  user.monthlyXp += 10;
  user.lastActivity = new Date().toISOString();

  const content = message.content.toLowerCase();

  for (const trigger of db.triggers.filter(t => t.enabled !== false)) {
    if (!content.includes(String(trigger.word).toLowerCase())) continue;

    if (!user.triggerHits[trigger.id]) user.triggerHits[trigger.id] = 0;
    user.triggerHits[trigger.id] += 1;

    const hits = user.triggerHits[trigger.id];
    const limit = trigger.limit || 1;

    logEvent("TRIGGER_HIT", {
      userId: message.author.id,
      username: message.author.tag,
      trigger: trigger.word,
      hits
    });

    if (hits >= limit) {
      if (trigger.action === "alert") {
        await message.channel.send(`⚠️ Trigger détecté pour ${message.author}. Mot : **${trigger.word}**`);
      }

      if (trigger.action === "delete") {
        await message.delete().catch(() => null);
      }

      if (trigger.action === "warn") {
        await message.delete().catch(() => null);
        user.warnings += 1;
        await message.channel.send(`⚠️ ${message.author}, avertissement. Mot interdit détecté.`);
      }

      if (trigger.action === "timeout_5m") {
        await message.delete().catch(() => null);
        await message.member.timeout(5 * 60 * 1000, `Trigger : ${trigger.word}`).catch(() => null);
      }

      if (trigger.action === "timeout_1h") {
        await message.delete().catch(() => null);
        await message.member.timeout(60 * 60 * 1000, `Trigger : ${trigger.word}`).catch(() => null);
      }
    }

    break;
  }

  saveDb(db);
});

client.on("voiceStateUpdate", (oldState, newState) => {
  const db = loadDb();

  const userId = newState.id || oldState.id;
  const member = newState.member || oldState.member;
  if (!member || member.user.bot) return;

  const user = ensureUser(db, userId, member.user.tag);

  const oldChannel = oldState.channelId;
  const newChannel = newState.channelId;
  const now = Date.now();

  if (!oldChannel && newChannel) {
    user.voiceJoinAt = now;
  }

  if (oldChannel && !newChannel) {
    if (user.voiceJoinAt) {
      const diff = now - user.voiceJoinAt;
      user.voiceMs += diff;
      user.weeklyVoiceMs += diff;
      user.monthlyVoiceMs += diff;

      const minutes = Math.floor(diff / 60000);
      const xpGain = minutes * 5;

      user.xp += xpGain;
      user.weeklyXp += xpGain;
      user.monthlyXp += xpGain;
      user.voiceJoinAt = null;
    }
  }

  if (oldChannel && newChannel && oldChannel !== newChannel) {
    user.voiceJoinAt = now;
  }

  saveDb(db);
});

client.on("guildMemberAdd", async member => {
  try {
    const guild = member.guild;
    const oldDb = loadDb();
    const oldCache = oldDb.invites.cache[guild.id] || {};

    const invites = await guild.invites.fetch();
    let usedInvite = null;

    invites.forEach(inv => {
      const old = oldCache[inv.code];
      if (old && (inv.uses || 0) > old.uses) {
        usedInvite = {
          code: inv.code,
          inviterId: inv.inviter?.id || null,
          inviterTag: inv.inviter?.tag || null
        };
      }
    });

    const db = loadDb();
    const joinedUser = ensureUser(db, member.id, member.user.tag);

    if (usedInvite && usedInvite.inviterId) {
      joinedUser.invitedBy = usedInvite.inviterId;

      const inviter = ensureUser(db, usedInvite.inviterId, usedInvite.inviterTag || "unknown");
      inviter.invites += 1;

      db.invites.joins[member.id] = usedInvite;
    }

    saveDb(db);
    await refreshInviteCache(guild);
  } catch (error) {
    logEvent("INVITE_TRACK_ERROR", { error: error.message });
  }
});

client.on("inviteCreate", invite => {
  refreshInviteCache(invite.guild).catch(() => null);
});

client.on("inviteDelete", invite => {
  refreshInviteCache(invite.guild).catch(() => null);
});

client.on("interactionCreate", async interaction => {
  if (!interaction.isChatInputCommand()) return;

  try {
    const member = interaction.member;
    const command = interaction.commandName;

    const publicCommands = ["ntm", "xp", "leaderboard", "overlay_url"];

    if (!publicCommands.includes(command) && !memberCanUse(member)) {
      return replySafe(interaction, {
        content: "❌ Tu n’as pas la permission d’utiliser cette commande.",
        ephemeral: true
      });
    }

    if (command === "ntm") {
      const db = loadDb();
      const uptime = Math.floor(process.uptime());

      return replySafe(interaction, {
        embeds: [
          new EmbedBuilder()
            .setTitle("✅ Bot fonctionnel")
            .addFields(
              { name: "Ping", value: `${client.ws.ping} ms`, inline: true },
              { name: "Uptime", value: `${Math.floor(uptime / 60)} min`, inline: true },
              { name: "Utilisateurs suivis", value: `${Object.keys(db.users).length}`, inline: true },
              { name: "Triggers actifs", value: `${db.triggers.filter(t => t.enabled !== false).length}`, inline: true },
              { name: "Dernière erreur", value: db.logs.lastError ? `\`${db.logs.lastError.type}\`` : "Aucune", inline: false }
            )
            .setTimestamp()
        ],
        ephemeral: true
      });
    }

    if (command === "clear") {
      const nombre = interaction.options.getInteger("nombre");
      await interaction.deferReply({ ephemeral: true });

      const messages = await interaction.channel.messages.fetch({ limit: nombre });
      const deleted = await interaction.channel.bulkDelete(messages, true);

      logEvent("CLEAR", {
        moderator: interaction.user.tag,
        channelId: interaction.channel.id,
        count: deleted.size
      });

      return interaction.editReply(`✅ ${deleted.size} messages supprimés.`);
    }

    if (command === "clear_user") {
      const target = interaction.options.getUser("membre");
      const nombre = interaction.options.getInteger("nombre");
      await interaction.deferReply({ ephemeral: true });

      const messages = await interaction.channel.messages.fetch({ limit: nombre });
      const filtered = messages.filter(m => m.author.id === target.id);
      const deleted = await interaction.channel.bulkDelete(filtered, true);

      return interaction.editReply(`✅ ${deleted.size} messages de ${target.tag} supprimés.`);
    }

    if (command === "clear_word") {
      const mot = interaction.options.getString("mot").toLowerCase();
      const nombre = interaction.options.getInteger("nombre");
      await interaction.deferReply({ ephemeral: true });

      const messages = await interaction.channel.messages.fetch({ limit: nombre });
      const filtered = messages.filter(m => m.content.toLowerCase().includes(mot));
      const deleted = await interaction.channel.bulkDelete(filtered, true);

      return interaction.editReply(`✅ ${deleted.size} messages contenant **${mot}** supprimés.`);
    }

    if (command === "xp") {
      const target = interaction.options.getUser("membre") || interaction.user;
      const db = loadDb();
      const user = ensureUser(db, target.id, target.tag);
      saveDb(db);

      return replySafe(interaction, {
        embeds: [
          new EmbedBuilder()
            .setTitle(`XP de ${target.username}`)
            .addFields(
              { name: "XP total", value: `${Math.floor(user.xp)}`, inline: true },
              { name: "XP semaine", value: `${Math.floor(user.weeklyXp)}`, inline: true },
              { name: "XP mois", value: `${Math.floor(user.monthlyXp)}`, inline: true },
              { name: "Messages", value: `${user.messages}`, inline: true },
              { name: "Temps vocal", value: formatMs(user.voiceMs), inline: true },
              { name: "Invites", value: `${user.invites}`, inline: true }
            )
        ]
      });
    }

    if (command === "leaderboard") {
      const type = interaction.options.getString("type") || "weeklyXp";
      const db = loadDb();

      const top = Object.values(db.users)
        .sort((a, b) => (b[type] || 0) - (a[type] || 0))
        .slice(0, 10);

      const lines = top.map((u, i) => {
        let value = u[type] || 0;
        if (type.includes("voice")) value = formatMs(value);
        else value = Math.floor(value);

        return `**${i + 1}.** <@${u.id}> — ${value}`;
      });

      return replySafe(interaction, {
        embeds: [
          new EmbedBuilder()
            .setTitle(`🏆 Leaderboard ${type}`)
            .setDescription(lines.join("\n") || "Aucune donnée.")
        ]
      });
    }

    if (command === "xp_channel") {
      const salon = interaction.options.getChannel("salon");
      const db = loadDb();
      db.settings.xpChannelId = salon.id;
      saveDb(db);

      return replySafe(interaction, {
        content: `✅ Salon XP configuré : ${salon}`,
        ephemeral: true
      });
    }

    if (command === "weekly_reset") {
      resetWeeklyLeaderboard();
      return replySafe(interaction, {
        content: "✅ Leaderboard semaine reset.",
        ephemeral: true
      });
    }

    if (command === "monthly_announce") {
      await announceMonthlyTop();
      return replySafe(interaction, {
        content: "✅ Top mensuel annoncé.",
        ephemeral: true
      });
    }

    if (command === "trigger_add") {
      const mot = interaction.options.getString("mot");
      const action = interaction.options.getString("action");
      const limite = interaction.options.getInteger("limite") || 1;

      const db = loadDb();
      const trigger = {
        id: `trg_${Date.now()}`,
        word: mot,
        action,
        limit: limite,
        enabled: true
      };

      db.triggers.push(trigger);
      saveDb(db);

      return replySafe(interaction, {
        content: `✅ Trigger ajouté : \`${trigger.id}\` mot **${mot}**, action **${action}**, limite **${limite}**.`,
        ephemeral: true
      });
    }

    if (command === "trigger_list") {
      const db = loadDb();

      const list = db.triggers.map(t => {
        return `\`${t.id}\` — **${t.word}** → ${t.action}, limite ${t.limit}, ${t.enabled === false ? "désactivé" : "actif"}`;
      });

      return replySafe(interaction, {
        content: list.join("\n") || "Aucun trigger.",
        ephemeral: true
      });
    }

    if (command === "trigger_remove") {
      const id = interaction.options.getString("id");
      const db = loadDb();
      db.triggers = db.triggers.filter(t => t.id !== id);
      saveDb(db);

      return replySafe(interaction, {
        content: `✅ Trigger supprimé : ${id}`,
        ephemeral: true
      });
    }

    if (command === "trigger_toggle") {
      const id = interaction.options.getString("id");
      const db = loadDb();
      const trigger = db.triggers.find(t => t.id === id);

      if (!trigger) {
        return replySafe(interaction, {
          content: "❌ Trigger introuvable.",
          ephemeral: true
        });
      }

      trigger.enabled = trigger.enabled === false;
      saveDb(db);

      return replySafe(interaction, {
        content: `✅ Trigger ${trigger.enabled ? "activé" : "désactivé"} : ${id}`,
        ephemeral: true
      });
    }

    if (command === "video") {
      const url = interaction.options.getString("lien");
      const db = loadDb();

      if (!db.video.enabled) {
        return replySafe(interaction, {
          content: "❌ La commande vidéo est désactivée.",
          ephemeral: true
        });
      }

      const allowed =
        db.video.allowedUsers.includes(interaction.user.id) ||
        isAdmin(interaction.user.id) && db.video.adminsCanUse;

      if (!allowed) {
        return replySafe(interaction, {
          content: "❌ Tu n’es pas autorisé à utiliser /video.",
          ephemeral: true
        });
      }

      const domain = normalizeUrlDomain(url);
      const allowedDomain = db.video.allowedDomains.some(d => domain === d || domain?.endsWith(`.${d}`));

      if (!allowedDomain) {
        return replySafe(interaction, {
          content: `❌ Domaine non autorisé. Domaines : ${db.video.allowedDomains.join(", ")}`,
          ephemeral: true
        });
      }

      const id = crypto.randomBytes(8).toString("hex");

      db.video.current = {
        id,
        url,
        embedUrl: toEmbedUrl(url),
        author: interaction.user.tag,
        authorId: interaction.user.id,
        createdAt: Date.now(),
        expiresAt: Date.now() + (db.video.durationSeconds || 120) * 1000
      };

      saveDb(db);

      return replySafe(interaction, {
        content: "✅ Vidéo envoyée sur l’overlay.",
        ephemeral: true
      });
    }

    if (command === "video_allow") {
      const target = interaction.options.getUser("membre");
      const db = loadDb();

      if (!db.video.allowedUsers.includes(target.id)) {
        db.video.allowedUsers.push(target.id);
      }

      saveDb(db);

      return replySafe(interaction, {
        content: `✅ ${target.tag} peut utiliser /video.`,
        ephemeral: true
      });
    }

    if (command === "video_deny") {
      const target = interaction.options.getUser("membre");
      const db = loadDb();

      db.video.allowedUsers = db.video.allowedUsers.filter(id => id !== target.id);
      saveDb(db);

      return replySafe(interaction, {
        content: `✅ ${target.tag} ne peut plus utiliser /video.`,
        ephemeral: true
      });
    }

    if (command === "video_permissions") {
      const db = loadDb();

      const list = db.video.allowedUsers.map(id => `<@${id}>`);

      return replySafe(interaction, {
        content: list.length ? list.join("\n") : "Aucune personne autorisée.",
        ephemeral: true
      });
    }

    if (command === "video_clear") {
      const db = loadDb();
      db.video.current = null;
      saveDb(db);

      return replySafe(interaction, {
        content: "✅ Vidéo effacée.",
        ephemeral: true
      });
    }

    if (command === "overlay_url") {
      const db = loadDb();
      const url = `${getPublicUrl()}/overlay/video?key=${db.video.overlayKey}`;

      return replySafe(interaction, {
        content: `🎥 URL overlay OBS :\n${url}`,
        ephemeral: true
      });
    }

    if (command === "valo_news") {
      const salon = interaction.options.getChannel("salon");
      const actif = interaction.options.getBoolean("actif");

      const db = loadDb();
      db.valorant.channelId = salon.id;
      db.valorant.enabled = actif;
      saveDb(db);

      return replySafe(interaction, {
        content: `✅ Actus VALORANT ${actif ? "activées" : "désactivées"} dans ${salon}.`,
        ephemeral: true
      });
    }

    if (command === "valo_test") {
      await postValorantNews(true);

      return replySafe(interaction, {
        content: "✅ Test actu VALORANT envoyé.",
        ephemeral: true
      });
    }

    if (command === "bot_user_add") {
      const target = interaction.options.getUser("membre");
      const db = loadDb();

      if (!db.permissions.users.includes(target.id)) {
        db.permissions.users.push(target.id);
      }

      saveDb(db);

      return replySafe(interaction, {
        content: `✅ ${target.tag} autorisé.`,
        ephemeral: true
      });
    }

    if (command === "bot_user_remove") {
      const target = interaction.options.getUser("membre");
      const db = loadDb();

      db.permissions.users = db.permissions.users.filter(id => id !== target.id);
      saveDb(db);

      return replySafe(interaction, {
        content: `✅ ${target.tag} retiré.`,
        ephemeral: true
      });
    }

    if (command === "bot_role_add") {
      const role = interaction.options.getRole("role");
      const db = loadDb();

      if (!db.permissions.roles.includes(role.id)) {
        db.permissions.roles.push(role.id);
      }

      saveDb(db);

      return replySafe(interaction, {
        content: `✅ Rôle ${role} autorisé.`,
        ephemeral: true
      });
    }

    if (command === "bot_role_remove") {
      const role = interaction.options.getRole("role");
      const db = loadDb();

      db.permissions.roles = db.permissions.roles.filter(id => id !== role.id);
      saveDb(db);

      return replySafe(interaction, {
        content: `✅ Rôle ${role} retiré.`,
        ephemeral: true
      });
    }

    if (command === "bot_permissions") {
      const db = loadDb();

      return replySafe(interaction, {
        content:
          `👤 Utilisateurs autorisés :\n${db.permissions.users.map(id => `<@${id}>`).join("\n") || "Aucun"}\n\n` +
          `🎭 Rôles autorisés :\n${db.permissions.roles.map(id => `<@&${id}>`).join("\n") || "Aucun"}`,
        ephemeral: true
      });
    }
  } catch (error) {
    console.error(error);
    logEvent("COMMAND_ERROR", {
      command: interaction.commandName,
      error: error.message,
      stack: error.stack
    });

    return replySafe(interaction, {
      content: "❌ Une erreur est survenue. Regarde les logs Railway.",
      ephemeral: true
    });
  }
});

function requirePanelAuth(req, res, next) {
  if (req.session && req.session.ok) return next();
  return res.redirect("/login");
}

function startWebServer() {
  const app = express();

  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());

  app.use(session({
    secret: process.env.SESSION_SECRET || "change-moi",
    resave: false,
    saveUninitialized: false
  }));

  app.get("/login", (req, res) => {
    res.send(`
<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <title>Connexion</title>
  <style>
    body { font-family: Arial; background:#0f172a; color:white; display:flex; height:100vh; align-items:center; justify-content:center; }
    .box { background:#1e293b; padding:30px; border-radius:14px; width:360px; }
    input, button { width:100%; padding:12px; margin-top:12px; border-radius:8px; border:0; }
    button { background:#5865f2; color:white; font-weight:bold; cursor:pointer; }
  </style>
</head>
<body>
  <form class="box" method="POST" action="/login">
    <h1>Panel Police Bot</h1>
    <input type="password" name="code" placeholder="Code admin" required>
    <button type="submit">Entrer</button>
  </form>
</body>
</html>
    `);
  });

  app.post("/login", (req, res) => {
    if (req.body.code === process.env.ADMIN_CODE) {
      req.session.ok = true;
      return res.redirect("/");
    }

    return res.status(403).send("Code incorrect.");
  });

  app.get("/logout", (req, res) => {
    req.session.destroy(() => res.redirect("/login"));
  });

  app.get("/", requirePanelAuth, (req, res) => {
    const db = loadDb();
    const overlayUrl = `${getPublicUrl(req)}/overlay/video?key=${db.video.overlayKey}`;

    const topXp = Object.values(db.users)
      .sort((a, b) => (b.weeklyXp || 0) - (a.weeklyXp || 0))
      .slice(0, 10);

    res.send(`
<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <title>Police Bot Panel</title>
  <style>
    body { margin:0; background:#0f172a; color:#e5e7eb; font-family:Arial; }
    main { max-width:1200px; margin:0 auto; padding:30px; }
    .card { background:#1e293b; padding:20px; border-radius:14px; margin-bottom:20px; }
    input, select, button, textarea { padding:10px; margin:5px 0; border-radius:8px; border:0; }
    button { background:#5865f2; color:white; cursor:pointer; font-weight:bold; }
    .danger { background:#dc2626; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(300px,1fr)); gap:20px; }
    code { background:#020617; padding:6px; border-radius:6px; word-break:break-all; display:block; }
    table { width:100%; border-collapse:collapse; }
    td, th { border-bottom:1px solid #334155; padding:8px; text-align:left; }
  </style>
</head>
<body>
<main>
  <h1>Police Bot Panel</h1>
  <p><a href="/logout" style="color:white">Déconnexion</a></p>

  <div class="card">
    <h2>URL Overlay OBS</h2>
    <code>${safeHtml(overlayUrl)}</code>
  </div>

  <div class="grid">
    <div class="card">
      <h2>Vidéo OBS/Twitch</h2>
      <form method="POST" action="/panel/video/settings">
        <label>
          <input type="checkbox" name="enabled" ${db.video.enabled ? "checked" : ""}>
          Activer /video
        </label><br>
        <label>
          <input type="checkbox" name="adminsCanUse" ${db.video.adminsCanUse ? "checked" : ""}>
          Admins peuvent utiliser /video
        </label><br>
        <input name="durationSeconds" type="number" value="${db.video.durationSeconds}" placeholder="Durée secondes">
        <input name="allowedDomains" value="${safeHtml(db.video.allowedDomains.join(","))}" placeholder="Domaines autorisés">
        <button>Enregistrer</button>
      </form>

      <form method="POST" action="/panel/video/send">
        <input name="url" placeholder="Lien vidéo">
        <button>Envoyer vidéo</button>
      </form>

      <form method="POST" action="/panel/video/clear">
        <button class="danger">Effacer vidéo</button>
      </form>

      <form method="POST" action="/panel/video/newkey">
        <button>Nouvelle clé overlay</button>
      </form>
    </div>

    <div class="card">
      <h2>Triggers</h2>
      <form method="POST" action="/panel/triggers/add">
        <input name="word" placeholder="Mot trigger" required>
        <select name="action">
          <option value="alert">Prévenir</option>
          <option value="delete">Supprimer</option>
          <option value="warn">Warn</option>
          <option value="timeout_5m">Timeout 5 min</option>
          <option value="timeout_1h">Timeout 1 h</option>
        </select>
        <input name="limit" type="number" value="1" min="1">
        <button>Ajouter</button>
      </form>

      ${db.triggers.map(t => `
        <form method="POST" action="/panel/triggers/remove" style="margin-top:8px">
          <input type="hidden" name="id" value="${safeHtml(t.id)}">
          <b>${safeHtml(t.word)}</b> — ${safeHtml(t.action)} — limite ${safeHtml(t.limit)}
          <button class="danger">Supprimer</button>
        </form>
      `).join("") || "<p>Aucun trigger.</p>"}
    </div>

    <div class="card">
      <h2>Actus VALORANT</h2>
      <form method="POST" action="/panel/valo/settings">
        <label>
          <input type="checkbox" name="enabled" ${db.valorant.enabled ? "checked" : ""}>
          Activer
        </label><br>
        <input name="channelId" value="${safeHtml(db.valorant.channelId || "")}" placeholder="ID salon Discord">
        <input name="sourceUrl" value="${safeHtml(db.valorant.sourceUrl)}">
        <button>Enregistrer</button>
      </form>
      <form method="POST" action="/panel/valo/test">
        <button>Tester annonce</button>
      </form>
    </div>

    <div class="card">
      <h2>XP</h2>
      <form method="POST" action="/panel/xp/channel">
        <input name="channelId" value="${safeHtml(db.settings.xpChannelId || "")}" placeholder="ID salon annonce XP">
        <button>Enregistrer salon XP</button>
      </form>
      <form method="POST" action="/panel/xp/weekly-reset">
        <button class="danger">Reset semaine maintenant</button>
      </form>
      <form method="POST" action="/panel/xp/monthly-announce">
        <button>Annoncer top mensuel</button>
      </form>
    </div>
  </div>

  <div class="card">
    <h2>Leaderboard semaine</h2>
    <table>
      <tr><th>#</th><th>Pseudo</th><th>XP semaine</th><th>Messages</th><th>Vocal</th></tr>
      ${topXp.map((u, i) => `
        <tr>
          <td>${i + 1}</td>
          <td>${safeHtml(u.username)}</td>
          <td>${Math.floor(u.weeklyXp || 0)}</td>
          <td>${u.weeklyMessages || 0}</td>
          <td>${formatMs(u.weeklyVoiceMs || 0)}</td>
        </tr>
      `).join("")}
    </table>
  </div>
</main>
</body>
</html>
    `);
  });

  app.post("/panel/video/settings", requirePanelAuth, (req, res) => {
    const db = loadDb();

    db.video.enabled = req.body.enabled === "on";
    db.video.adminsCanUse = req.body.adminsCanUse === "on";
    db.video.durationSeconds = Number(req.body.durationSeconds) || 120;
    db.video.allowedDomains = String(req.body.allowedDomains || "youtube.com,youtu.be,twitch.tv")
      .split(",")
      .map(x => x.trim().replace(/^www\./, "").toLowerCase())
      .filter(Boolean);

    saveDb(db);
    res.redirect("/");
  });

  app.post("/panel/video/send", requirePanelAuth, (req, res) => {
    const db = loadDb();
    const url = req.body.url;

    db.video.current = {
      id: crypto.randomBytes(8).toString("hex"),
      url,
      embedUrl: toEmbedUrl(url),
      author: "panel",
      createdAt: Date.now(),
      expiresAt: Date.now() + (db.video.durationSeconds || 120) * 1000
    };

    saveDb(db);
    res.redirect("/");
  });

  app.post("/panel/video/clear", requirePanelAuth, (req, res) => {
    const db = loadDb();
    db.video.current = null;
    saveDb(db);
    res.redirect("/");
  });

  app.post("/panel/video/newkey", requirePanelAuth, (req, res) => {
    const db = loadDb();
    db.video.overlayKey = crypto.randomBytes(16).toString("hex");
    saveDb(db);
    res.redirect("/");
  });

  app.post("/panel/triggers/add", requirePanelAuth, (req, res) => {
    const db = loadDb();

    db.triggers.push({
      id: `trg_${Date.now()}`,
      word: req.body.word,
      action: req.body.action,
      limit: Number(req.body.limit) || 1,
      enabled: true
    });

    saveDb(db);
    res.redirect("/");
  });

  app.post("/panel/triggers/remove", requirePanelAuth, (req, res) => {
    const db = loadDb();
    db.triggers = db.triggers.filter(t => t.id !== req.body.id);
    saveDb(db);
    res.redirect("/");
  });

  app.post("/panel/valo/settings", requirePanelAuth, (req, res) => {
    const db = loadDb();

    db.valorant.enabled = req.body.enabled === "on";
    db.valorant.channelId = req.body.channelId || null;
    db.valorant.sourceUrl = req.body.sourceUrl || "https://playvalorant.com/fr-fr/news/";

    saveDb(db);
    res.redirect("/");
  });

  app.post("/panel/valo/test", requirePanelAuth, async (req, res) => {
    await postValorantNews(true).catch(error => {
      logEvent("PANEL_VALO_TEST_ERROR", { error: error.message });
    });

    res.redirect("/");
  });

  app.post("/panel/xp/channel", requirePanelAuth, (req, res) => {
    const db = loadDb();
    db.settings.xpChannelId = req.body.channelId || null;
    saveDb(db);
    res.redirect("/");
  });

  app.post("/panel/xp/weekly-reset", requirePanelAuth, (req, res) => {
    resetWeeklyLeaderboard();
    res.redirect("/");
  });

  app.post("/panel/xp/monthly-announce", requirePanelAuth, async (req, res) => {
    await announceMonthlyTop();
    res.redirect("/");
  });

  app.get("/api/video/current", (req, res) => {
    const db = loadDb();

    if (!db.video || !db.video.current) {
      return res.json({
        id: null,
        url: null,
        embedUrl: null
      });
    }

    const current = db.video.current;

    if (current.expiresAt && Date.now() > current.expiresAt) {
      db.video.current = null;
      saveDb(db);

      return res.json({
        id: null,
        url: null,
        embedUrl: null
      });
    }

    return res.json({
      id: current.id,
      url: current.url,
      embedUrl: current.embedUrl || current.url,
      author: current.author || null,
      createdAt: current.createdAt || null
    });
  });

  app.get("/overlay/video", (req, res) => {
    const db = loadDb();

    const key = req.query.key;

    if (db.video.overlayKey && key !== db.video.overlayKey) {
      return res.status(403).send("Clé overlay invalide.");
    }

    res.send(`
<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <title>Overlay vidéo</title>
  <style>
    html,
    body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: transparent;
      overflow: hidden;
    }

    #videoFrame {
      width: 100vw;
      height: 100vh;
      border: none;
      display: none;
      background: transparent;
    }

    #empty {
      width: 100vw;
      height: 100vh;
      display: none;
      background: transparent;
    }
  </style>
</head>
<body>
  <iframe
    id="videoFrame"
    allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
    allowfullscreen
  ></iframe>

  <div id="empty"></div>

  <script>
    const iframe = document.getElementById("videoFrame");
    const empty = document.getElementById("empty");

    let currentVideoId = null;

    async function checkVideo() {
      try {
        const response = await fetch("/api/video/current");
        const data = await response.json();

        if (!data || !data.url || !data.id) {
          if (currentVideoId !== null) {
            currentVideoId = null;
            iframe.src = "";
            iframe.style.display = "none";
            empty.style.display = "block";
          }

          return;
        }

        /*
          CORRECTION IMPORTANTE :
          On change iframe.src seulement si l'ID de vidéo change.
          Donc l'overlay peut vérifier toutes les 2 secondes
          sans reset la vidéo en cours.
        */
        if (data.id !== currentVideoId) {
          currentVideoId = data.id;
          iframe.src = data.embedUrl || data.url;
          iframe.style.display = "block";
          empty.style.display = "none";
        }
      } catch (error) {
        console.error("Erreur overlay vidéo :", error);
      }
    }

    checkVideo();
    setInterval(checkVideo, 2000);
  </script>
</body>
</html>
    `);
  });

  const PORT = process.env.PORT || 3000;

  app.listen(PORT, () => {
    console.log(`🌐 Panel web lancé sur le port ${PORT}`);
  });
}

client.on("error", error => {
  logEvent("DISCORD_CLIENT_ERROR", {
    error: error.message,
    stack: error.stack
  });
});

client.on("shardError", error => {
  logEvent("DISCORD_SHARD_ERROR", {
    error: error.message,
    stack: error.stack
  });
});

(async () => {
  try {
    if (process.argv.includes("--register-only")) {
      await registerCommands();
      process.exit(0);
    }

    await registerCommands();

    console.log("🚀 Tentative de connexion à Discord...");
    await client.login(process.env.DISCORD_TOKEN);
  } catch (error) {
    console.error("❌ ERREUR START :", error);

    logEvent("START_FAILED", {
      error: error.message,
      stack: error.stack
    });

    process.exit(1);
  }
})();
