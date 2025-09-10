// index.js (Werewolf 2.0)
// Requirements: npm install whatsapp-web.js qrcode-terminal

const { Client, LocalAuth } = require("whatsapp-web.js");
const qrcode = require("qrcode-terminal");
const fs = require("fs");
const crypto = require("crypto");

const client = new Client({
  authStrategy: new LocalAuth(),
  puppeteer: {
    args: ['--no-sandbox','--disable-setuid-sandbox'],
    headless: true
  }
});

/* -------------------------
   Storage: usernames.json
   ------------------------- */
const USER_FILE = "usernames.json";
let USER_MAP = {};
if (fs.existsSync(USER_FILE)) {
  try { USER_MAP = JSON.parse(fs.readFileSync(USER_FILE)); } catch (e) { USER_MAP = {}; }
}
function saveUserMap(){ fs.writeFileSync(USER_FILE, JSON.stringify(USER_MAP,null,2)); }
function getUsername(id){ return USER_MAP[id] || id.split("@")[0]; }

/* -------------------------
   Game state (single-group)
   ------------------------- */
let gameActive = false;
let players = [];           // array of player IDs (e.g. '62812...@c.us' or 'xxxx@g.us' for group? we use sender IDs)
let roles = {};             // roles[playerId] = "Werewolf"/"Seer"/...
let alive = {};             // alive[playerId] = true/false
let lovers = [];            // [playerId1, playerId2]
let phase = "waiting";      // waiting | night | day
let phaseTimer = null;

// action storage for choices
let nightActionOptions = {};   // nightActionOptions[playerId] = [candidateId, ...]  (for DM menu)
let dayVoteOptions = {};       // dayVoteOptions[playerId] = [candidateId, ...]    (for DM menu)

// role-specific collected inputs
let werewolfVotes = {};    // werewolfVotes[werewolfId] = targetId
let guardianChoice = null; // guardianChoice = playerId (last guardian choice)
let cupidSelections = {};  // cupidSelections[cupidId] = [firstId] or [firstId, secondId]

// day votes
let votes = {};            // votes[voterId] = targetId

// durations (ms), defaults but can be set on !start: !start <durasi_siang> <durasi_malam>
let DAY_DURATION = 45000;   // will be replaced by param (seconds -> ms)
let NIGHT_DURATION = 30000;

/* -------------------------
   Roles list (can expand)
   ------------------------- */
const ROLE_LIST = ["Werewolf","Seer","Guardian","Cupid","Villager"];

/* -------------------------
   Helpers
   ------------------------- */
function log(...args){ console.log(new Date().toISOString(), ...args); }

function resetGameAndNotify(chat){
  clearTimeout(phaseTimer);
  gameActive = false;
  players = [];
  roles = {};
  alive = {};
  lovers = [];
  phase = "waiting";
  nightActionOptions = {};
  dayVoteOptions = {};
  werewolfVotes = {};
  guardianChoice = null;
  cupidSelections = {};
  votes = {};
  DAY_DURATION = 45000;
  NIGHT_DURATION = 30000;
  chat.sendMessage("⏹️ Game selesai / dibatalkan.");
}

function assignRolesAndDM(){
  // shuffle players
  const shuffled = [...players].sort(()=> Math.random() - 0.5);
  roles = {};
  alive = {};
  lovers = [];
  nightActionOptions = {};
  dayVoteOptions = {};
  werewolfVotes = {};
  guardianChoice = null;
  cupidSelections = {};
  votes = {};

  shuffled.forEach((p,i)=>{
    const role = i < ROLE_LIST.length ? ROLE_LIST[i] : "Villager";
    roles[p] = role;
    alive[p] = true;

    // send DM with role greeting
    client.sendMessage(p, `👋 Hai *${getUsername(p)}*!\n🎭 Role kamu adalah: *${role}*`);
  });

  log("Assigned roles:", Object.entries(roles).map(([k,v]) => `${getUsername(k)}:${v}`).join(", "));
}

function listAlivePlayers(){
  return players.filter(p => alive[p]);
}

function buildCandidateList(excludeIds=[]){
  // returns a fresh array of alive players excluding excludeIds
  return listAlivePlayers().filter(x => !excludeIds.includes(x));
}

/* -------------------------
   Phase functions
   ------------------------- */
function startNight(chat){
  phase = "night";
  nightActionOptions = {};
  werewolfVotes = {};
  guardianChoice = null;
  cupidSelections = {};
  chat.sendMessage(`🌙 *Malam tiba!* (durasi ${NIGHT_DURATION/1000}s)\nBot akan mengirim DM ke pemain yang memiliki aksi malam.`);

  // For every alive player who has a role action, send DM with candidates
  listAlivePlayers().forEach(p => {
    const role = roles[p];
    if (!role) return;

    // Build candidate list = all alive except self (Cupid special handled)
    let candidates = buildCandidateList([p]);

    if (role === "Werewolf"){
      // Werewolf picks victim via DM (but we collect votes from all werewolves and tally at end)
      if (candidates.length === 0) {
        client.sendMessage(p, "🐺 Tidak ada target (kamu satu-satunya pemain hidup).");
        return;
      }
      nightActionOptions[p] = candidates;
      const menu = candidates.map((c,i)=> `${i+1}. ${getUsername(c)}`).join("\n");
      client.sendMessage(p, `🐺 Kamu adalah *Werewolf*.\nPilih pemain yang ingin dibunuh malam ini:\n${menu}\n\nBalas di chat pribadi bot dengan: !<nomor>`);
    }

    else if (role === "Seer"){
      if (candidates.length === 0){
        client.sendMessage(p, "🔮 Tidak ada target untuk dicek.");
        return;
      }
      nightActionOptions[p] = candidates;
      const menu = candidates.map((c,i)=> `${i+1}. ${getUsername(c)}`).join("\n");
      client.sendMessage(p, `🔮 Kamu adalah *Seer*.\nPilih pemain untuk diperiksa role-nya:\n${menu}\n\nBalas di chat pribadi bot dengan: !<nomor>`);
    }

    else if (role === "Guardian"){
      if (candidates.length === 0){
        client.sendMessage(p, "🛡️ Tidak ada yang bisa dilindungi.");
        return;
      }
      nightActionOptions[p] = candidates;
      const menu = candidates.map((c,i)=> `${i+1}. ${getUsername(c)}`).join("\n");
      client.sendMessage(p, `🛡️ Kamu adalah *Guardian*.\nPilih pemain untuk dilindungi malam ini:\n${menu}\n\nBalas di chat pribadi bot dengan: !<nomor>`);
    }

    else if (role === "Cupid"){
      // Cupid flow: pick 2 lovers (stepwise)
      if (candidates.length < 2){
        client.sendMessage(p, "💘 Tidak cukup pemain untuk menjodohkan.");
        return;
      }
      // store candidate list for Cupid as well
      nightActionOptions[p] = candidates;
      cupidSelections[p] = []; // empty -> will collect 2
      const menu = candidates.map((c,i)=> `${i+1}. ${getUsername(c)}`).join("\n");
      client.sendMessage(p, `💘 Kamu adalah *Cupid*.\nPilih *pemain pertama* untuk dijodohkan:\n${menu}\n\nBalas di chat pribadi bot dengan: !<nomor>`);
    }

    // Villager or other roles → no night action
  });

  // schedule night end
  phaseTimer = setTimeout(()=> {
    // Resolve werewolf kills (tally)
    let target = null;
    const counts = {};
    Object.values(werewolfVotes).forEach(t => counts[t] = (counts[t]||0)+1);
    // choose target with max votes (if any)
    const entries = Object.entries(counts);
    if (entries.length>0){
      entries.sort((a,b)=> b[1]-a[1]); // desc
      target = entries[0][0];
      nightActionOptions = nightActionOptions || {};
      // store chosen victim (string id)
      // But we must consider guardianChoice (set earlier by guardian DM) at startDay resolution
      // We'll store in nightActionsHolder
      nightActionsHolder.kill = target;
    } else {
      nightActionsHolder.kill = null;
    }

    // proceed to day
    startDay(chat);
  }, NIGHT_DURATION);
}

// helper holder for kill chosen by werewolves (since we tally in timer)
let nightActionsHolder = { kill: null, guard: null };

function startDay(chat){
  phase = "day";

  // incorporate guardianChoice stored earlier (guardianChoice variable)
  const killId = nightActionsHolder.kill;
  const guardId = guardianChoice;

  if (killId && (!guardId || killId !== guardId)){
    // kill happens
    if (alive[killId]) {
      alive[killId] = false;
      chat.sendMessage(`🌅 *Pagi tiba!* \n⚰️ Korban malam: *${getUsername(killId)}*`);
      // lovers die together
      if (lovers.includes(killId)){
        lovers.forEach(lp => { if (alive[lp]) alive[lp]=false; });
        chat.sendMessage("💞 Karena seorang lover mati, pasangannya juga mati!");
      }
    } else {
      chat.sendMessage("🌅 Pagi tiba! Tetapi korban sudah mati sebelumnya.");
    }
  } else {
    chat.sendMessage("🌅 Pagi tiba! Tidak ada korban malam ini.");
  }

  // reset night holder for next night
  nightActionsHolder = { kill:null, guard:null };
  guardianChoice = null;

  if (checkWinAndMaybeEnd(chat)) return;

  // Day: send DM menus to all alive players for voting
  votes = {};
  dayVoteOptions = {};

  listAlivePlayers().forEach(p => {
    const candidates = buildCandidateList([p]);
    dayVoteOptions[p] = candidates;
    if (candidates.length === 0){
      client.sendMessage(p, "🗳️ Tidak ada kandidat untuk divote.");
      return;
    }
    const menu = candidates.map((c,i)=> `${i+1}. ${getUsername(c)}`).join("\n");
    client.sendMessage(p, `🗳️ Siang: Pilih siapa yang akan digantung:\n${menu}\n\nBalas di chat pribadi bot dengan: !<nomor>`);
  });

  chat.sendMessage(`🗳️ Siang dimulai (durasi ${DAY_DURATION/1000}s). Voting lewat DM ke bot.`);
  // schedule end of voting
  clearTimeout(phaseTimer);
  phaseTimer = setTimeout(()=> endVotingAndProceed(chat), DAY_DURATION);
}

function endVotingAndProceed(chat){
  // tally votes
  const counts = {};
  Object.values(votes).forEach(t => counts[t] = (counts[t]||0)+1);
  const entries = Object.entries(counts).sort((a,b)=> b[1]-a[1]); // desc
  if (entries.length>0){
    const victim = entries[0][0];
    alive[victim] = false;
    chat.sendMessage(`⚖️ Hasil voting: *${getUsername(victim)}* digantung!`);
    if (lovers.includes(victim)){
      lovers.forEach(lp => { if (alive[lp]) alive[lp]=false; });
      chat.sendMessage("💞 Karena lover mati, pasangannya juga mati!");
    }
  } else {
    chat.sendMessage("⚖️ Voting selesai: Tidak ada yang digantung.");
  }

  if (checkWinAndMaybeEnd(chat)) return;

  // reset per-day structures
  votes = {};
  dayVoteOptions = {};

  // next night: compute guardianChoice already stored, werewolfVotes will be collected in next night
  // start night again
  startNight(chat);
}

function checkWinAndMaybeEnd(chat){
  const wolves = players.filter(p => alive[p] && roles[p] === "Werewolf").length;
  const villagers = players.filter(p => alive[p] && roles[p] !== "Werewolf").length;

  if (wolves === 0){
    chat.sendMessage("🎉 Villager menang! Semua werewolf telah mati.");
    resetGameAndNotify(chat);
    return true;
  }
  if (wolves >= villagers){
    chat.sendMessage("🐺 Werewolf menang! Mereka menguasai desa.");
    resetGameAndNotify(chat);
    return true;
  }
  return false;
}

/* -------------------------
   Message handler
   ------------------------- */
client.on("qr", qr => qrcode.generate(qr, { small:true }));
client.on("ready", ()=> log("Bot ready"));

client.on("message", async msg => {
  // identify sender (player id)
  // In group messages msg.author exists with group sender id; for private chat msg.from is the user id.
  const chat = await msg.getChat();
  const senderId = msg.fromMe ? client.info.wid._serialized : (msg.author || msg.from);
  const body = (msg.body || "").trim();

  // --- Username setter (private or group)
  if (body.startsWith("!usn")){
    const parts = body.split(" ").slice(1);
    const name = parts.join(" ").trim();
    if (!name){
      msg.reply("⚠️ Format: !usn <username>");
      return;
    }
    USER_MAP[senderId] = name;
    saveUserMap();
    msg.reply(`✅ Username kamu diset: *${name}*`);
    return;
  }

  // --- menu (group)
  if (body === "!menu" && chat.isGroup){
    chat.sendMessage(
`📖 *MENU WEREWOLF 2.0*

🎮 Mulai Game (2 menit join)
!start <durasi_siang_detik> <durasi_malam_detik>
!forcestart  (mulai langsung jika >=6 pemain)

✅ Join Game
!join

👤 Set Username (boleh di group atau DM)
!usn <nama>

📋 Lihat Pemain
!players

🎭 Lihat role (DM)
!role

⏹️ Akhiri Game (group)
!end

*Catatan:* semua aksi peran (Werewolf/Seer/Guardian/Cupid) & voting dilakukan lewat *chat pribadi* dengan bot.`
    );
    return;
  }

  // --- start game (group)
  if (body.startsWith("!start") && chat.isGroup){
    if (gameActive){ chat.sendMessage("⚠️ Game sudah berjalan."); return; }
    // parse durations
    const parts = body.split(" ");
    if (parts.length >= 3){
      const d = parseInt(parts[1],10);
      const n = parseInt(parts[2],10);
      if (!isNaN(d) && d>0) DAY_DURATION = d*1000;
      if (!isNaN(n) && n>0) NIGHT_DURATION = n*1000;
    } else {
      // keep defaults
    }
    gameActive = true;
    players = [];
    roles = {};
    alive = {};
    lovers = [];
    phase = "waiting";
    chat.sendMessage(`🎮 Game dimulai! Ketik *!join* dalam 120 detik untuk bergabung.\nDurasi siang: ${DAY_DURATION/1000}s, malam: ${NIGHT_DURATION/1000}s`);
    // join timer 120s
    setTimeout(()=>{
      if (!gameActive) return; // might have been cancelled
      if (players.length < 6){
        chat.sendMessage("⚠️ Pemain kurang dari 6. Game dibatalkan.");
        resetGameAndNotify(chat);
        return;
      }
      assignRolesAndDM();
      startNight(chat);
    }, 120000);
    return;
  }

  // --- forcestart (group) ---
  if (body === "!forcestart" && chat.isGroup && phase === "waiting" && gameActive){
    if (players.length < 6){ chat.sendMessage("⚠️ Minimal 6 pemain untuk forcestart."); return; }
    assignRolesAndDM();
    startNight(chat);
    return;
  }

  // --- join (group) ---
  if (body === "!join" && chat.isGroup && gameActive && phase === "waiting"){
    if (!players.includes(senderId)){
      players.push(senderId);
      chat.sendMessage(`✅ ${getUsername(senderId)} bergabung (slot ${players.length}).`);
    } else {
      chat.sendMessage("⚠️ Kamu sudah terdaftar.");
    }
    return;
  }

  // --- players (group) ---
  if (body === "!players" && chat.isGroup && gameActive){
    chat.sendMessage(gameStatus());
    return;
  }

  // --- role (private) --- allow user to request their assigned role via DM
  if (body === "!role"){
    // user may invoke in group or dm; but we must DM them
    if (!roles[senderId]) {
      // if role not yet assigned
      client.sendMessage(senderId, "⚠️ Role belum dibagikan atau kamu tidak terdaftar di game.");
    } else {
      client.sendMessage(senderId, `🎭 Role kamu: *${roles[senderId]}*`);
    }
    return;
  }

  // --- end (group)
  if (body === "!end" && chat.isGroup){
    resetGameAndNotify(chat);
    return;
  }

  /* -----------------------
     Private action processing
     - ALL numeric commands like "!1" from private chat are interpreted here
     - they map to current nightActionOptions or dayVoteOptions depending on phase
     ----------------------- */
  if (!chat.isGroup && body.startsWith("!")){
    // parse number after !
    const arg = body.slice(1).trim();
    const num = parseInt(arg,10);
    if (isNaN(num)){
      msg.reply("⚠️ Format aksi: balas nomor daftar yang dikirim bot, contoh: !1");
      return;
    }

    // If user not in game or not alive, ignore politely
    if (!players.includes(senderId)){
      msg.reply("⚠️ Kamu tidak terdaftar di game.");
      return;
    }
    if (!alive[senderId]){
      msg.reply("⚠️ Kamu sudah mati dan tidak bisa beraksi.");
      return;
    }

    // NIGHT phase actions (Werewolf, Seer, Guardian, Cupid)
    if (phase === "night"){
      const role = roles[senderId];
      const options = nightActionOptions[senderId];
      if (!options || options.length === 0){
        msg.reply("⚠️ Kamu tidak memiliki aksi malam ini.");
        return;
      }
      if (num<1 || num>options.length){
        msg.reply("⚠️ Pilihan tidak valid. Pilih nomor sesuai daftar.");
        return;
      }
      const target = options[num-1];

      if (role === "Werewolf"){
        // store werewolf vote for tally later
        werewolfVotes[senderId] = target;
        msg.reply(`🐺 Suara kamu diterima untuk target: *${getUsername(target)}*`);
        log(`Werewolf vote by ${getUsername(senderId)} -> ${getUsername(target)}`);
        return;
      }

      if (role === "Seer"){
        // immediate reveal DM
        msg.reply(`🔮 Hasil pemeriksaan: *${getUsername(target)}* adalah role *${roles[target]}*`);
        log(`Seer ${getUsername(senderId)} checked ${getUsername(target)} => ${roles[target]}`);
        return;
      }

      if (role === "Guardian"){
        guardianChoice = target; // last guardian choice stands
        nightActionsHolder.guard = target;
        msg.reply(`🛡️ Kamu melindungi: *${getUsername(target)}* malam ini.`);
        log(`Guardian ${getUsername(senderId)} guards ${getUsername(target)}`);
        return;
      }

      if (role === "Cupid"){
        // Cupid two-step selection
        if (!cupidSelections[senderId]) cupidSelections[senderId] = [];
        const sel = cupidSelections[senderId];
        if (sel.length === 0){
          sel.push(target);
          msg.reply(`💘 Kamu memilih *${getUsername(target)}* sebagai lover pertama. Sekarang pilih lover kedua dengan balasan !<nomor> (DM).`);
        } else if (sel.length === 1){
          if (target === sel[0]) {
            msg.reply("⚠️ Tidak bisa memilih pemain yang sama. Pilih pemain lain.");
            return;
          }
          sel.push(target);
          lovers.push(sel[0], sel[1]);
          msg.reply(`💘 Kamu menjodohkan: *${getUsername(sel[0])}* ❤️ *${getUsername(sel[1])}*`);
          // inform lovers privately (optional)
          client.sendMessage(sel[0], `💘 Kamu dijodohkan dengan *${getUsername(sel[1])}* (Cupid).`);
          client.sendMessage(sel[1], `💘 Kamu dijodohkan dengan *${getUsername(sel[0])}* (Cupid).`);
          log(`Cupid ${getUsername(senderId)} paired ${getUsername(sel[0])} & ${getUsername(sel[1])}`);
        } else {
          msg.reply("⚠️ Cupid sudah selesai memilih lovers.");
        }
        return;
      }

      // Villager or other no-night-action
      msg.reply("⚠️ Kamu tidak memiliki aksi malam ini.");
      return;
    } // end phase night

    // DAY phase actions: voting via DM
    if (phase === "day"){
      const options = dayVoteOptions[senderId];
      if (!options || options.length === 0){
        msg.reply("⚠️ Tidak ada kandidat untuk divote.");
        return;
      }
      if (num<1 || num>options.length){
        msg.reply("⚠️ Pilihan tidak valid.");
        return;
      }
      const target = options[num-1];
      votes[senderId] = target;
      msg.reply(`🗳️ Suaramu tercatat untuk *${getUsername(target)}*`);
      log(`Vote from ${getUsername(senderId)} -> ${getUsername(target)}`);
      return;
    }

    // Waiting / other phases: ignore numeric DM
    msg.reply("⚠️ Saat ini tidak ada aksi yang bisa dilakukan.");
    return;
  } // end private numeric commands

  // If group message prefix commands other than above are handled earlier.
}); // end message handler

client.initialize();
