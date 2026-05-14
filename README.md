# Police Bot Save + VALORANT jeu uniquement

## Railway

Build Command:
```bash
npm install
```

Start Command:
```bash
npm start
```

Variables Railway obligatoires:
```env
DISCORD_TOKEN=token_du_bot
CLIENT_ID=application_id_discord
GUILD_ID=id_du_serveur
ADMIN_IDS=ton_id_discord
ADMIN_CODE=code_pour_le_site
SESSION_SECRET=une_phrase_random
PUBLIC_URL=https://police-1-production.up.railway.app
TZ=Europe/Paris
```

## Sauvegarde des paramètres

Dans Railway, ajoute un Volume sur ton service avec le mount path:
```txt
/app/data
```

Le bot sauvegarde tout dans:
```txt
data/db.json
```

Ce qui est sauvegardé: triggers, XP, leaderboards, clé overlay, options vidéo, salon VALORANT, source VALORANT, salon XP.

## Discord Developer Portal

Active:
- Server Members Intent
- Message Content Intent

Invite le bot avec:
- bot
- applications.commands
- Administrator au début

## Commandes utiles

```txt
/ntm
/overlay_url
/valo_news salon:#actus actif:true
/valo_test
/xp
/leaderboard
/clear nombre:50
/trigger_add mot:... action:... limite:...
/trigger_remove id:...
/video lien:...
/video_allow membre:@pseudo
/xp_channel salon:#annonces
```

## Site

Ouvre:
```txt
https://police-1-production.up.railway.app
```

Entre le code `ADMIN_CODE`.
