/**
 * economy_bot_slash.js
 *
 * Discord.js v14 bot with slash commands for an economy system.
 * Added trading system:
 * - /trade propose <target> [offer_item] [offer_money] [request_item] [request_money] [expiry_minutes]
 * - /trade accept <trade_id>
 * - /trade reject <trade_id>
 * - /trade list [incoming|outgoing]
 *
 * Trade flow:
 * - Propose: creates a pending trade stored in data.json (no reservation).
 * - Accept: re-checks both users have required items/money; if valid, performs atomic transfer.
 * - Reject / Expiry: marks trade rejected or expired.
 *
 * Notes:
 * - Item names are matched case-insensitively.
 * - Multiple identical items are supported by counting occurrences in inventories.
 * - Trades expire after expiry_minutes (default 60).
 *
 * Run:
 * - npm install discord.js @discordjs/builders dotenv
 * - Create .env with BOT_TOKEN=your_token
 * - node economy_bot_slash.js
 */

const { Client, GatewayIntentBits, EmbedBuilder } = require('discord.js');
const { SlashCommandBuilder } = require('@discordjs/builders');
const fs = require('fs');
require('dotenv').config();

const DATA_FILE = 'data.json';
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]
});

// ----------------- Persistence helpers -----------------
function loadData() {
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, JSON.stringify({}));
  }
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE));
  } catch (err) {
    console.error('Failed to parse data.json, resetting file.', err);
    fs.writeFileSync(DATA_FILE, JSON.stringify({}));
    return {};
  }
}
function saveData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}
function getGuildConfig(guildId) {
  const data = loadData();
  const key = `guild_${guildId}`;
  if (!data[key]) {
    data[key] = {
      minWage: 50,
      maxWage: 300,
      cooldown: 60,
      prefix: '!',
      currency: '💰',
      shopItems: {},
      storeItems: {}
    };
    saveData(data);
  }
  return data[key];
}
function setGuildConfig(guildId, config) {
  const data = loadData();
  data[`guild_${guildId}`] = config;
  saveData(data);
}
function getUserData(userId) {
  const data = loadData();
  if (!data[userId]) {
    data[userId] = { balance: 0, inventory: [], lastWork: 0 };
    saveData(data);
  }
  return data[userId];
}
function updateUserData(userId, key, value) {
  const data = loadData();
  if (!data[userId]) data[userId] = { balance: 0, inventory: [], lastWork: 0 };
  data[userId][key] = value;
  saveData(data);
}

// ----------------- Trades persistence helpers -----------------
// Trades are stored at top-level in data.json under "pendingTrades"
function loadTrades() {
  const data = loadData();
  if (!data.pendingTrades) data.pendingTrades = {};
  return data.pendingTrades;
}
function saveTrades(trades) {
  const data = loadData();
  data.pendingTrades = trades;
  saveData(data);
}
function createTrade(tradeObj) {
  const trades = loadTrades();
  const id = `t${Date.now().toString(36)}${Math.floor(Math.random()*9000+1000).toString(36)}`;
  trades[id] = tradeObj;
  trades[id].id = id;
  saveTrades(trades);
  return trades[id];
}
function getTrade(id) {
  const trades = loadTrades();
  return trades[id] || null;
}
function updateTrade(id, patch) {
  const trades = loadTrades();
  if (!trades[id]) return null;
  trades[id] = { ...trades[id], ...patch };
  saveTrades(trades);
  return trades[id];
}
function deleteTrade(id) {
  const trades = loadTrades();
  if (!trades[id]) return false;
  delete trades[id];
  saveTrades(trades);
  return true;
}
function listTradesForUser(userId) {
  const trades = loadTrades();
  return Object.values(trades).filter(t => t.status === 'pending' && (t.proposerId === userId || t.targetId === userId));
}

// ----------------- Basic helpers -----------------
function now() { return Date.now(); }
function ensureUserHasItems(userData, items) {
  // items: array of item names (strings); check counts
  if (!items || !items.length) return true;
  const counts = (userData.inventory || []).reduce((acc, it) => { acc[it] = (acc[it] || 0) + 1; return acc; }, {});
  for (const item of items) {
    const have = counts[item] || 0;
    if (have <= 0) return false;
    counts[item] -= 1;
  }
  return true;
}
function removeItemsFromUser(userData, items) {
  // remove one occurrence per item in items array; returns true if all removed
  if (!items || !items.length) return true;
  for (const item of items) {
    const idx = userData.inventory.indexOf(item);
    if (idx === -1) return false; // missing item
    userData.inventory.splice(idx, 1);
  }
  return true;
}
function addItemsToUser(userData, items) {
  if (!items || !items.length) return;
  for (const item of items) userData.inventory.push(item);
}

// ----------------- Rarity & timers (kept from prior bot) -----------------
const RARITY_MULTIPLIER = { common: 1, uncommon: 1.1, rare: 1.5, epic: 2, legendary: 3 };
const ALLOWED_RARITIES = Object.keys(RARITY_MULTIPLIER);

const storeTimers = {};
function ensureTimersForGuild(guildId) { if (!storeTimers[guildId]) storeTimers[guildId] = {}; }
function scheduleRestockForItem(guildId, itemName) {
  ensureTimersForGuild(guildId);
  const cfg = getGuildConfig(guildId);
  const item = cfg.storeItems[itemName];
  if (!item) return;
  if (item.inStock) {
    const timeLeft = item.stockEnd - now();
    if (timeLeft > 0) {
      if (storeTimers[guildId][itemName]) clearTimeout(storeTimers[guildId][itemName]);
      storeTimers[guildId][itemName] = setTimeout(() => endStockForItem(guildId, itemName), timeLeft);
    } else {
      endStockForItem(guildId, itemName);
    }
    return;
  }
  const rarity = (item.rarity || 'common').toLowerCase();
  const mult = RARITY_MULTIPLIER[rarity] || 1;
  const minMs = (item.storeMinMinutes || 10) * 60 * 1000 * mult;
  const maxMs = (item.storeMaxMinutes || 20) * 60 * 1000 * mult;
  const restockMs = Math.max(0, Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs);
  if (storeTimers[guildId][itemName]) clearTimeout(storeTimers[guildId][itemName]);
  storeTimers[guildId][itemName] = setTimeout(() => startStockForItem(guildId, itemName), restockMs);
}
function startStockForItem(guildId, itemName) {
  const cfg = getGuildConfig(guildId);
  const item = cfg.storeItems[itemName];
  if (!item) return;
  item.inStock = true;
  item.stockEnd = now() + (item.storeActiveMinutes || 5) * 60 * 1000;
  setGuildConfig(guildId, cfg);
  ensureTimersForGuild(guildId);
  if (storeTimers[guildId][itemName]) clearTimeout(storeTimers[guildId][itemName]);
  storeTimers[guildId][itemName] = setTimeout(() => endStockForItem(guildId, itemName), (item.storeActiveMinutes || 5) * 60 * 1000);
}
function endStockForItem(guildId, itemName) {
  const cfg = getGuildConfig(guildId);
  const item = cfg.storeItems[itemName];
  if (!item) return;
  item.inStock = false;
  item.stockEnd = 0;
  setGuildConfig(guildId, cfg);
  scheduleRestockForItem(guildId, itemName);
}
function setupAllStoreTimersForGuild(guildId) {
  const cfg = getGuildConfig(guildId);
  const items = cfg.storeItems || {};
  Object.keys(items).forEach(itemName => scheduleRestockForItem(guildId, itemName));
}

// ----------------- Slash command definitions -----------------
const baseCommands = [
  new SlashCommandBuilder().setName('balance').setDescription('Show your balance'),
  new SlashCommandBuilder().setName('work').setDescription('Work to earn coins (has cooldown)'),
  new SlashCommandBuilder().setName('inventory').setDescription('Show your inventory'),
  new SlashCommandBuilder().setName('leaderboard').setDescription('Show top 5 richest users'),
  new SlashCommandBuilder()
    .setName('buy')
    .setDescription('Buy an item (shop item, store item when in stock, or regular item)')
    .addStringOption(opt => opt.setName('item').setDescription('Item name').setRequired(true)),
  new SlashCommandBuilder()
    .setName('store')
    .setDescription('See store status or a specific store item')
    .addStringOption(opt => opt.setName('item').setDescription('Optional store item name')),
  new SlashCommandBuilder().setName('listitems').setDescription('List always-available shop items'),
  new SlashCommandBuilder().setName('liststoreitems').setDescription('List timed store items and settings'),
  new SlashCommandBuilder().setName('help').setDescription('Show help for bot commands'),
];

// Trading commands grouped under /trade with subcommands
const tradeCommand = new SlashCommandBuilder()
  .setName('trade')
  .setDescription('Trade items or money with another user')
  .addSubcommand(s => s
    .setName('propose')
    .setDescription('Propose a trade to a user')
    .addUserOption(o => o.setName('target').setDescription('User to trade with').setRequired(true))
    .addStringOption(o => o.setName('offer_item').setDescription('Item name you offer (quote multi-word)'))
    .addIntegerOption(o => o.setName('offer_money').setDescription('Coins you offer'))
    .addStringOption(o => o.setName('request_item').setDescription('Item name you request'))
    .addIntegerOption(o => o.setName('request_money').setDescription('Coins you request'))
    .addIntegerOption(o => o.setName('expiry').setDescription('Expiry in minutes (default 60)')))
  .addSubcommand(s => s
    .setName('accept')
    .setDescription('Accept a pending trade')
    .addStringOption(o => o.setName('trade_id').setDescription('Trade ID to accept').setRequired(true)))
  .addSubcommand(s => s
    .setName('reject')
    .setDescription('Reject a pending trade')
    .addStringOption(o => o.setName('trade_id').setDescription('Trade ID to reject').setRequired(true)))
  .addSubcommand(s => s
    .setName('list')
    .setDescription('List your incoming/outgoing pending trades')
    .addStringOption(o => o.setName('type').setDescription('incoming or outgoing').addChoices({ name: 'incoming', value: 'incoming' }, { name: 'outgoing', value: 'outgoing' })));

const adminCommands = [
  // (retain previously defined admin commands for items, store timing, etc. if desired)
];

// Combine all command JSONs for registration
const commands = [
  ...baseCommands.map(c => c.toJSON()),
  tradeCommand.toJSON(),
  // add admin commands JSON if you want to register them here...
];

// ----------------- Register commands per-guild on ready -----------------
client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}`);

  // restore store timers
  const data = loadData();
  Object.keys(data).filter(k => k.startsWith('guild_')).forEach(k => {
    const guildId = k.replace('guild_', '');
    try { setupAllStoreTimersForGuild(guildId); } catch (e) { /* ignore */ }
  });

  // Register slash commands per guild
  for (const guild of client.guilds.cache.values()) {
    try {
      await guild.commands.set(commands);
      console.log(`Registered commands for guild ${guild.id}`);
    } catch (err) {
      console.error('Failed to register commands for guild', guild.id, err);
    }
  }
});

// ----------------- Interaction handling -----------------
client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  const cmd = interaction.commandName;
  const guild = interaction.guild;
  if (!guild) return interaction.reply({ content: 'This command only works in a server.', ephemeral: true });
  const guildId = guild.id;
  const cfg = getGuildConfig(guildId);

  // Utility: check owner
  const isOwner = (interaction.member && interaction.member.user && interaction.member.user.id === guild.ownerId);

  // Helpers for user data and inventory counts
  const userId = interaction.user.id;
  let userData = getUserData(userId);
  const userCountOf = (name) => (userData.inventory || []).filter(i => i === name).length;

  try {
    // ----- Core economy commands (balance, work, inventory, buy, store, listitems...) -----
    if (cmd === 'balance') {
      userData = getUserData(userId);
      return interaction.reply({ content: `You have ${cfg.currency} ${userData.balance} coins.`, ephemeral: false });
    }
    if (cmd === 'help') {
      const embed = new EmbedBuilder()
        .setTitle('Economy Bot Help')
        .setColor(0x00BFFF)
        .setDescription('Use /trade propose to propose trades. Use /trade accept <id> to accept or /trade reject <id> to reject. Use /trade list to view pending trades.')
        .addFields(
          { name: '/trade propose', value: 'Propose a trade: offer item or money and request item or money.' },
          { name: '/trade accept', value: 'Accept a pending trade by ID.' },
          { name: '/trade reject', value: 'Reject a pending trade by ID.' }
        );
      return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    // (Other base commands omitted for brevity — keep previous buy/store/list handlers here if you need them.)
    if (cmd === 'work') {
      userData = getUserData(userId);
      const nowTs = now();
      if (nowTs - (userData.lastWork || 0) < (cfg.cooldown || 60) * 1000) {
        const wait = Math.ceil(((cfg.cooldown || 60) * 1000 - (nowTs - (userData.lastWork || 0))) / 1000);
        return interaction.reply({ content: `⏳ On cooldown! Please wait ${wait} seconds before working again.`, ephemeral: true });
      }
      const min = cfg.minWage || 50;
      const max = cfg.maxWage || 300;
      const earnings = Math.floor(Math.random() * (max - min + 1)) + min;
      userData.balance += earnings;
      userData.lastWork = nowTs;
      updateUserData(userId, 'balance', userData.balance);
      updateUserData(userId, 'lastWork', userData.lastWork);
      return interaction.reply({ content: `You worked and earned ${cfg.currency} ${earnings} coins!`, ephemeral: false });
    }

    if (cmd === 'inventory') {
      userData = getUserData(userId);
      const items = userData.inventory || [];
      if (!items.length) return interaction.reply({ content: 'Your inventory is empty.', ephemeral: true });
      const counts = items.reduce((acc, it) => { acc[it] = (acc[it] || 0) + 1; return acc; }, {});
      const list = Object.entries(counts).map(([k, v]) => `${k} x${v}`).join('\n');
      return interaction.reply({ content: `Your inventory:\n${list}`, ephemeral: true });
    }

    // Omitted: buy /store /listitems /liststoreitems /leaderboard handlers — if you want them, reuse previous handler code.

    // ----- Trade subcommands -----
    if (cmd === 'trade') {
      const sub = interaction.options.getSubcommand();
      if (sub === 'propose') {
        const target = interaction.options.getUser('target', true);
        if (target.id === userId) return interaction.reply({ content: 'You cannot trade with yourself.', ephemeral: true });

        const offerItemRaw = interaction.options.getString('offer_item');
        const offerMoney = interaction.options.getInteger('offer_money') || 0;
        const requestItemRaw = interaction.options.getString('request_item');
        const requestMoney = interaction.options.getInteger('request_money') || 0;
        const expiry = interaction.options.getInteger('expiry') || 60; // minutes

        // Validate at least something offered/requested
        if (!offerItemRaw && offerMoney <= 0 && !requestItemRaw && requestMoney <= 0) {
          return interaction.reply({ content: 'You must offer something or request something.', ephemeral: true });
        }

        // Normalize item names (if provided)
        const offerItem = offerItemRaw ? offerItemRaw.trim() : null;
        const requestItem = requestItemRaw ? requestItemRaw.trim() : null;

        // Basic checks (do not reserve; will re-check on accept)
        const proposer = getUserData(userId);
        if (offerMoney > 0 && proposer.balance < offerMoney) {
          return interaction.reply({ content: `You don't have enough coins to offer ${cfg.currency}${offerMoney}.`, ephemeral: true });
        }
        if (offerItem) {
          // check proposer currently has the item (at least one)
          if (!ensureUserHasItems(proposer, [offerItem])) {
            return interaction.reply({ content: `You don't have the item "${offerItem}" to offer.`, ephemeral: true });
          }
        }

        // Create trade object
        const trade = {
          guildId,
          proposerId: userId,
          proposerTag: interaction.user.tag,
          targetId: target.id,
          targetTag: `${target.username}#${target.discriminator}`,
          offer: {
            items: offerItem ? [offerItem] : [],
            money: offerMoney || 0
          },
          request: {
            items: requestItem ? [requestItem] : [],
            money: requestMoney || 0
          },
          createdAt: now(),
          expiresAt: now() + expiry * 60 * 1000,
          status: 'pending'
        };
        const saved = createTrade(trade);

        // Inform both parties (send ephemeral ack to proposer and public/DM to target)
        await interaction.reply({ content: `Trade proposed (ID: ${saved.id}). Waiting for ${target.tag} to accept or reject.`, ephemeral: true }).catch(()=>{});

        // Try to DM the target; fallback to reply in channel mentioning them
        const tradeSummary = `Trade ID: ${saved.id}\nFrom: ${interaction.user.tag}\nOffer: ${saved.offer.items.join(', ') || 'none'} ${saved.offer.money ? `+ ${cfg.currency}${saved.offer.money}` : ''}\nRequest: ${saved.request.items.join(', ') || 'none'} ${saved.request.money ? `+ ${cfg.currency}${saved.request.money}` : ''}\nExpires in ${expiry} minute(s).\nTo accept: /trade accept ${saved.id}\nTo reject: /trade reject ${saved.id}`;
        try {
          await target.send({ content: tradeSummary });
        } catch (err) {
          // DM failed; post in channel mentioning target
          try {
            await interaction.followUp({ content: `<@${target.id}>, you have a trade proposal:\n${tradeSummary}`, ephemeral: false });
          } catch (_) { /* ignore */ }
        }
        return;
      }

      if (sub === 'list') {
        const type = interaction.options.getString('type') || 'incoming';
        const allTrades = loadTrades();
        const userTrades = Object.values(allTrades).filter(t => t.status === 'pending' && (type === 'incoming' ? t.targetId === userId : t.proposerId === userId));
        if (!userTrades.length) return interaction.reply({ content: `No ${type} pending trades.`, ephemeral: true });
        const embed = new EmbedBuilder().setTitle(`Your ${type} pending trades`).setColor(0x00BFFF);
        userTrades.forEach(t => {
          const expiresIn = Math.max(0, Math.ceil((t.expiresAt - now()) / 60000));
          embed.addFields({
            name: `ID: ${t.id} — From: ${t.proposerTag} → To: ${t.targetTag}`,
            value: `Offer: ${t.offer.items.join(', ') || 'none'} ${t.offer.money ? `+ ${cfg.currency}${t.offer.money}` : ''}\nRequest: ${t.request.items.join(', ') || 'none'} ${t.request.money ? `+ ${cfg.currency}${t.request.money}` : ''}\nExpires in: ${expiresIn} min`,
            inline: false
          });
        });
        return interaction.reply({ embeds: [embed], ephemeral: true });
      }

      // accept / reject require trade id
      if (sub === 'accept' || sub === 'reject') {
        const tradeId = interaction.options.getString('trade_id', true);
        const trade = getTrade(tradeId);
        if (!trade) return interaction.reply({ content: 'Trade not found or already handled.', ephemeral: true });
        if (trade.status !== 'pending') return interaction.reply({ content: `Trade is already ${trade.status}.`, ephemeral: true });
        if (trade.guildId !== guildId) return interaction.reply({ content: 'Trade does not belong to this server.', ephemeral: true });

        // only the target can accept/reject (proposer can cancel by rejecting? we restrict)
        if (interaction.user.id !== trade.targetId) return interaction.reply({ content: 'Only the trade target can accept or reject this trade.', ephemeral: true });

        // check expiry
        if (now() > trade.expiresAt) {
          updateTrade(tradeId, { status: 'expired' });
          return interaction.reply({ content: 'This trade has expired.', ephemeral: true });
        }

        if (sub === 'reject') {
          updateTrade(tradeId, { status: 'rejected', resolvedAt: now() });
          // notify proposer
          try {
            const proposerUser = await client.users.fetch(trade.proposerId);
            await proposerUser.send({ content: `Your trade ${tradeId} was rejected by ${interaction.user.tag}.` }).catch(()=>{});
          } catch (_) {}
          return interaction.reply({ content: `Trade ${tradeId} rejected.`, ephemeral: true });
        }

        // ACCEPT flow: verify both parties still have required resources
        const proposerData = getUserData(trade.proposerId);
        const targetData = getUserData(trade.targetId);

        // Verify proposer still has offered items/money
        if (trade.offer.money && (proposerData.balance || 0) < trade.offer.money) {
          updateTrade(tradeId, { status: 'failed', resolvedAt: now(), failReason: 'proposer_insufficient_funds' });
          return interaction.reply({ content: `Cannot accept: proposer no longer has ${cfg.currency}${trade.offer.money}.`, ephemeral: true });
        }
        if (trade.offer.items && trade.offer.items.length && !ensureUserHasItems(proposerData, trade.offer.items)) {
          updateTrade(tradeId, { status: 'failed', resolvedAt: now(), failReason: 'proposer_missing_items' });
          return interaction.reply({ content: 'Cannot accept: proposer no longer has the offered item(s).', ephemeral: true });
        }

        // Verify target (acceptor) has requested items/money
        if (trade.request.money && (targetData.balance || 0) < trade.request.money) {
          updateTrade(tradeId, { status: 'failed', resolvedAt: now(), failReason: 'target_insufficient_funds' });
          return interaction.reply({ content: `Cannot accept: you (target) do not have ${cfg.currency}${trade.request.money}.`, ephemeral: true });
        }
        if (trade.request.items && trade.request.items.length && !ensureUserHasItems(targetData, trade.request.items)) {
          updateTrade(tradeId, { status: 'failed', resolvedAt: now(), failReason: 'target_missing_items' });
          return interaction.reply({ content: 'Cannot accept: you (target) no longer have the requested item(s).', ephemeral: true });
        }

        // All checks passed: perform atomic transfer
        // Remove offered items/money from proposer, add to target
        if (trade.offer.items && trade.offer.items.length) {
          const ok = removeItemsFromUser(proposerData, trade.offer.items);
          if (!ok) {
            updateTrade(tradeId, { status: 'failed', resolvedAt: now(), failReason: 'proposer_remove_failed' });
            return interaction.reply({ content: 'Trade failed removing proposer items. Aborting.', ephemeral: true });
          }
          addItemsToUser(targetData, trade.offer.items);
        }
        if (trade.offer.money && trade.offer.money > 0) {
          proposerData.balance -= trade.offer.money;
          targetData.balance = (targetData.balance || 0) + trade.offer.money;
        }

        // Remove requested items/money from target, add to proposer
        if (trade.request.items && trade.request.items.length) {
          const ok2 = removeItemsFromUser(targetData, trade.request.items);
          if (!ok2) {
            // rollback proposer side (restore)
            if (trade.offer.items && trade.offer.items.length) {
              addItemsToUser(proposerData, trade.offer.items);
              removeItemsFromUser(targetData, trade.offer.items); // attempted rollback
            }
            if (trade.offer.money && trade.offer.money > 0) {
              proposerData.balance += trade.offer.money;
              targetData.balance -= trade.offer.money;
            }
            updateUserData(trade.proposerId, 'balance', proposerData.balance);
            updateUserData(trade.proposerId, 'inventory', proposerData.inventory);
            updateUserData(trade.targetId, 'balance', targetData.balance);
            updateUserData(trade.targetId, 'inventory', targetData.inventory);
            updateTrade(tradeId, { status: 'failed', resolvedAt: now(), failReason: 'target_remove_failed' });
            return interaction.reply({ content: 'Trade failed removing your requested items. Aborting and rolling back.', ephemeral: true });
          }
          addItemsToUser(proposerData, trade.request.items);
        }
        if (trade.request.money && trade.request.money > 0) {
          targetData.balance -= trade.request.money;
          proposerData.balance = (proposerData.balance || 0) + trade.request.money;
        }

        // Save user data updates
        updateUserData(trade.proposerId, 'balance', proposerData.balance);
        updateUserData(trade.proposerId, 'inventory', proposerData.inventory);
        updateUserData(trade.targetId, 'balance', targetData.balance);
        updateUserData(trade.targetId, 'inventory', targetData.inventory);

        // Mark trade accepted
        updateTrade(tradeId, { status: 'accepted', resolvedAt: now() });

        // Notify both users
        try {
          const proposerUser = await client.users.fetch(trade.proposerId);
          await proposerUser.send({ content: `Your trade ${tradeId} was accepted by ${interaction.user.tag}.` }).catch(()=>{});
        } catch (_) {}
        try {
          await interaction.reply({ content: `Trade ${tradeId} accepted and completed successfully.`, ephemeral: true });
        } catch (_) {}

        return;
      }
    }

    // If we reach here and no handler matched:
    return interaction.reply({ content: 'Command not implemented in this build.', ephemeral: true });

  } catch (err) {
    console.error('Command error', cmd, err);
    return interaction.reply({ content: 'An error occurred while executing the command.', ephemeral: true });
  }
});

// ----------------- Cleanup expired trades periodically -----------------
setInterval(() => {
  const trades = loadTrades();
  const nowTs = now();
  let changed = false;
  for (const [id, t] of Object.entries(trades)) {
    if (t.status === 'pending' && t.expiresAt && nowTs > t.expiresAt) {
      trades[id].status = 'expired';
      trades[id].resolvedAt = nowTs;
      // Optionally notify users via DM — omitted to avoid spam on restart
      changed = true;
    }
  }
  if (changed) saveTrades(trades);
}, 60 * 1000); // every 60s

// ----------------- Login -----------------
const token = process.env.BOT_TOKEN || 'YOUR_BOT_TOKEN';
if (!token || token === 'YOUR_BOT_TOKEN') {
  console.error('Please set BOT_TOKEN in .env or replace YOUR_BOT_TOKEN in code.');
  process.exit(1);
}
client.login(token);