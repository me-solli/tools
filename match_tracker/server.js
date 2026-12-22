const express = require("express")
const fs = require("fs")
const path = require("path")
const cors = require("cors")
const crypto = require("crypto")
const webPush = require("web-push")

const app = express()

app.use(cors())
app.use(express.json({ limit: "15mb" }))

const DATA_DIR = process.env.DATA_DIR || (process.platform === "win32"
  ? path.join(__dirname, "data")
  : "/data")

const FILE = path.join(DATA_DIR, "data.json")
const LIVE_PHOTO_FILE = path.join(DATA_DIR, "live_photos.json")
const REACTIONS_FILE = path.join(DATA_DIR, "reactions.json")
const GUEST_TOKENS_FILE = path.join(DATA_DIR, "guest_ticker_tokens.json")
const GUEST_REQUESTS_FILE = path.join(DATA_DIR, "guest_ticker_requests.json")
const TEAM_SESSIONS_FILE = path.join(DATA_DIR, "team_sessions.json")
const PUSH_SUBSCRIPTIONS_FILE = path.join(DATA_DIR, ".push-subscriptions.json")
const NEXT_GAME_REMINDERS_FILE = path.join(DATA_DIR, ".next-game-reminders.json")
const GUEST_ADMIN_PUSH_FILE = path.join(DATA_DIR, ".guest-admin-push.json")
const PUSH_VAPID_FILE = path.join(DATA_DIR, ".push-vapid.json")
const LIVE_PHOTO_DIR = path.join(DATA_DIR, "live_photos")
const STATIC_DIR = __dirname

const LIVE_PHOTO_TTL_MS = 30 * 24 * 60 * 60 * 1000


// ============================================================
// LIVE PHOTO QUEUE
// ============================================================

// Wichtig:
// Mehrere Bilder können vom Tablet gleichzeitig hochgeladen werden.
// Ohne Queue können mehrere Requests gleichzeitig dieselbe alte
// live_photos.json lesen und sich anschließend gegenseitig überschreiben.
//
// Deshalb werden alle Änderungen an live_photos.json nacheinander
// abgearbeitet.

let livePhotoQueue = Promise.resolve()
let reactionsQueue = Promise.resolve()
let nextGameReminderSweepRunning = false

function pushKeys(){
  if(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY){
    return {publicKey:process.env.VAPID_PUBLIC_KEY,privateKey:process.env.VAPID_PRIVATE_KEY}
  }
  ensureStorage()
  if(fs.existsSync(PUSH_VAPID_FILE)){
    try{return JSON.parse(fs.readFileSync(PUSH_VAPID_FILE,"utf8"))}catch{}
  }
  const keys=webPush.generateVAPIDKeys()
  fs.writeFileSync(PUSH_VAPID_FILE,JSON.stringify(keys),{mode:0o600})
  return keys
}

function configurePush(){
  const keys=pushKeys()
  webPush.setVapidDetails(process.env.VAPID_SUBJECT || "https://rare-kindness-production.up.railway.app",keys.publicKey,keys.privateKey)
  return keys
}

function readPushSubscriptions(){
  ensureStorage()
  try{
    const subscriptions=JSON.parse(fs.readFileSync(PUSH_SUBSCRIPTIONS_FILE,"utf8"))
    return Array.isArray(subscriptions)?subscriptions:[]
  }catch{return []}
}

function writePushSubscriptions(subscriptions){
  ensureStorage()
  const temp=PUSH_SUBSCRIPTIONS_FILE+".tmp"
  fs.writeFileSync(temp,JSON.stringify(subscriptions,null,2),{mode:0o600})
  fs.renameSync(temp,PUSH_SUBSCRIPTIONS_FILE)
}

function readNextGameReminders(){
  ensureStorage()
  try{const value=JSON.parse(fs.readFileSync(NEXT_GAME_REMINDERS_FILE,"utf8"));return Array.isArray(value)?value:[]}catch{return []}
}
function writeNextGameReminders(reminders){
  ensureStorage()
  const temp=NEXT_GAME_REMINDERS_FILE+".tmp"
  fs.writeFileSync(temp,JSON.stringify(reminders,null,2),{mode:0o600})
  fs.renameSync(temp,NEXT_GAME_REMINDERS_FILE)
}

function readGuestAdminPushSubscriptions(){
  ensureStorage()
  try{const value=JSON.parse(fs.readFileSync(GUEST_ADMIN_PUSH_FILE,"utf8"));return Array.isArray(value)?value:[]}catch{return []}
}
function writeGuestAdminPushSubscriptions(subscriptions){
  ensureStorage()
  const temp=GUEST_ADMIN_PUSH_FILE+".tmp"
  fs.writeFileSync(temp,JSON.stringify(subscriptions,null,2),{mode:0o600})
  fs.renameSync(temp,GUEST_ADMIN_PUSH_FILE)
}

function validPushEndpoint(value){
  try{
    const url=new URL(value)
    const host=url.hostname.toLowerCase()
    const allowed=host==="fcm.googleapis.com" || host==="web.push.apple.com" || host.endsWith(".push.apple.com") || host==="updates.push.services.mozilla.com" || host.endsWith(".push.services.mozilla.com") || host.endsWith(".notify.windows.com")
    return url.protocol==="https:" && !url.username && !url.password && (!url.port || url.port==="443") && allowed
  }catch{return false}
}

function scoreForMatch(match){
  const events=Array.isArray(match?.events)?match.events:[]
  const forUs=events.filter(event=>event?.type==="goal" || (event?.type==="ownGoal"&&event?.ownGoalResult==="forUs")).length
  const againstUs=events.filter(event=>event?.type==="goalAgainst" || (event?.type==="ownGoal"&&event?.ownGoalResult==="againstUs")).length
  const away=match?.homeAway==="away"
  return away?{home:againstUs,away:forUs}:{home:forUs,away:againstUs}
}

function isMatchCompleted(match, now=Date.now()){
  const state=match?.liveState||{},events=Array.isArray(match?.events)?match.events:[]
  if(state.completed||state.phase==="ended")return true
  if(!state.startTime&&events.length>0)return true
  if(!events.length)return false
  const date=String(match?.date||""),time=String(match?.time||"23:59").slice(0,5)
  const scheduledAt=new Date(`${date}T${time}:00`).getTime()
  // Older saved matches may retain their timer start time without the completed
  // flag. Once the scheduled kickoff is well in the past, saved events are the
  // reliable result record. A six-hour margin avoids classifying delayed live games.
  return Number.isFinite(scheduledAt)&&scheduledAt+6*60*60*1000<now
}

function eventSignature(event){
  return String(event?.id || [event?.type,event?.time,event?.minute,event?.player,event?.opponentNumber,event?.ownGoalResult].join("|"))
}

async function sendPush(payload,subscriptions=readPushSubscriptions(),persistSubscriptions=writePushSubscriptions,ttlSeconds=300){
  if(!subscriptions.length)return 0
  configurePush()
  const expired=new Set()
  let sent=0
  await Promise.allSettled(subscriptions.map(async entry=>{
    try{
      await webPush.sendNotification(entry.subscription,JSON.stringify(payload),{TTL:ttlSeconds})
      sent++
    }catch(error){
      if(error.statusCode===404 || error.statusCode===410)expired.add(entry.subscription.endpoint)
      else console.warn("PUSH SEND FAILED:",error.statusCode||error.message)
    }
  }))
  if(expired.size)persistSubscriptions(subscriptions.filter(entry=>!expired.has(entry.subscription.endpoint)))
  return sent
}

async function sendDueNextGameReminders(){
  if(nextGameReminderSweepRunning)return
  nextGameReminderSweepRunning=true
  try{
    const now=Date.now(),reminders=readNextGameReminders()
    for(const reminder of reminders){
      if(Number(reminder.kickoffAt)<=now){
        writeNextGameReminders(readNextGameReminders().filter(entry=>entry.id!==reminder.id))
        continue
      }
      if(Number(reminder.sendAt)>now)continue
      const {home,away}=reminder.sides||{}
      const payload={
        title:"⚽ Spiel in einer Stunde",
        body:`${home||reminder.team||"Mannschaft"} – ${away||reminder.opponent||"Gegner"}${reminder.location?` · ${reminder.location}`:""}`,
        url:"./index.html#start",
        tag:`next-game-reminder-${reminder.matchId}`
      }
      const sent=await sendPush(payload,[{subscription:reminder.subscription}],()=>{},3600)
      const latest=readNextGameReminders(),current=latest.find(entry=>entry.id===reminder.id)
      if(current){
        current.attempts=Number(current.attempts||0)+1
        if(sent||current.attempts>=6)writeNextGameReminders(latest.filter(entry=>entry.id!==reminder.id))
        else writeNextGameReminders(latest)
      }
    }
  }catch(error){console.warn("NEXT GAME REMINDER ERROR:",error.message)}
  finally{nextGameReminderSweepRunning=false}
}

function matchSides(match){
  return match?.homeAway==="away"
    ? {home:match.opponent||"Gegner offen",away:match.team||"Mannschaft"}
    : {home:match.team||"Mannschaft",away:match.opponent||"Gegner offen"}
}

function notifyMatchChanges(previous,next){
  if(!previous||!next)return
  const oldState=previous?.liveState||{},state=next.liveState||{}
  const sides=matchSides(next),score=scoreForMatch(next)
  const matchup=`${sides.home} – ${sides.away}`
  const scoreText=`${sides.home} ${score.home}–${score.away} ${sides.away}`
  const notifications=[]
  const firstStart=!oldState.startTime && state.startTime && !state.pausedAt && !oldState.completed && Number(state.period||1)===1 && state.phase!=="ended"
  if(firstStart)notifications.push({title:"⚽ Das Spiel beginnt",body:matchup,url:"./index.html#ticker",tag:`match-${next.id}-start`})
  const oldEvents=new Set((Array.isArray(previous?.events)?previous.events:[]).map(eventSignature))
  const newGoals=(Array.isArray(next.events)?next.events:[]).filter(event=>["goal","goalAgainst","ownGoal"].includes(event?.type)&&!oldEvents.has(eventSignature(event)))
  for(const event of newGoals){
    const minute=Number.isFinite(Number(event.minute))?` · ${event.minute}. Minute`:""
    const forUs=event.type==="goal"||(event.type==="ownGoal"&&event.ownGoalResult==="forUs")
    const scoringTeam=forUs?(next.team||"Unsere Mannschaft"):(next.opponent||"Gegner")
    let scorer=""
    if(event.type==="goal") scorer=String(event.player||"").trim()
    else if(event.type==="goalAgainst") scorer=event.opponentNumber?`Gegner Nr. ${String(event.opponentNumber).trim()}`:"Gegner"
    else {
      const side=event.ownGoalResult==="forUs"?"Gegner":"Spieler"
      scorer=`Eigentor ${side}${event.playerNumber?` Nr. ${String(event.playerNumber).trim()}`:""}`
    }
    const scoreLine=`${score.home}–${score.away}`
    const title=scorer&&event.type==="goal"
      ? `⚽ Tor durch ${scorer}`
      : forUs?`⚽ Tor für ${scoringTeam}`:`🥅 Tor für ${scoringTeam}`
    const scorerDetail=event.type==="goal"?"":(scorer?` · ${scorer}`:"")
    notifications.push({
      title,
      body:`${scoringTeam} · ${scoreLine}${scorerDetail}${minute}`,
      url:"./index.html#ticker",
      tag:`match-${next.id}-goal-${eventSignature(event)}`
    })
  }
  if(!oldState.completed && state.completed){
    notifications.push({title:"🏁 Spiel beendet",body:scoreText,url:"./index.html#ticker",tag:`match-${next.id}-finished`})
  }
  for(const payload of notifications)sendPush(payload).catch(error=>console.warn("PUSH ERROR:",error.message))
}

function withLivePhotoLock(task) {
  const run = livePhotoQueue.then(task, task)

  livePhotoQueue = run.catch(() => {})

  return run
}

function withReactionsLock(task) {
  const run = reactionsQueue.then(task, task)
  reactionsQueue = run.catch(() => {})
  return run
}


// ============================================================
// INITIAL DATA
// ============================================================

function createInitialData() {
  return {
    teams: [],
    players: [],
    matches: [],
    activeTeam: null,
    teamPasswords: {}
  }
}


// ============================================================
// STORAGE
// ============================================================

function ensureStorage() {

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  }

  if (!fs.existsSync(LIVE_PHOTO_DIR)) {
    fs.mkdirSync(LIVE_PHOTO_DIR, { recursive: true })
  }

  if (!fs.existsSync(FILE)) {
    fs.writeFileSync(
      FILE,
      JSON.stringify(createInitialData(), null, 2)
    )

    console.log("data.json wurde erstellt:", FILE)
  }

  if (!fs.existsSync(LIVE_PHOTO_FILE)) {
    fs.writeFileSync(
      LIVE_PHOTO_FILE,
      JSON.stringify([], null, 2)
    )
  }

  if (!fs.existsSync(REACTIONS_FILE)) {
    fs.writeFileSync(REACTIONS_FILE, JSON.stringify({ visitors: {}, matches: {} }, null, 2))
  }
  if (!fs.existsSync(GUEST_TOKENS_FILE)) fs.writeFileSync(GUEST_TOKENS_FILE, JSON.stringify({}, null, 2))
  if (!fs.existsSync(GUEST_REQUESTS_FILE)) fs.writeFileSync(GUEST_REQUESTS_FILE, JSON.stringify({}, null, 2), { mode: 0o600 })
  if (!fs.existsSync(TEAM_SESSIONS_FILE)) fs.writeFileSync(TEAM_SESSIONS_FILE, JSON.stringify({}, null, 2))
  if (!fs.existsSync(PUSH_SUBSCRIPTIONS_FILE)) fs.writeFileSync(PUSH_SUBSCRIPTIONS_FILE, JSON.stringify([]), { mode: 0o600 })
  if (!fs.existsSync(NEXT_GAME_REMINDERS_FILE)) fs.writeFileSync(NEXT_GAME_REMINDERS_FILE, JSON.stringify([]), { mode: 0o600 })
  if (!fs.existsSync(GUEST_ADMIN_PUSH_FILE)) fs.writeFileSync(GUEST_ADMIN_PUSH_FILE, JSON.stringify([]), { mode: 0o600 })
}


function readData() {

  ensureStorage()

  try {

    const raw = fs.readFileSync(FILE, "utf-8")
    const parsed = JSON.parse(raw)

    return normalizeIncomingData(parsed)

  } catch (error) {

    console.error("READ ERROR:", error)

    const fallback = createInitialData()

    fs.writeFileSync(
      FILE,
      JSON.stringify(fallback, null, 2)
    )

    return fallback
  }
}


function writeData(nextData) {

  ensureStorage()

  fs.writeFileSync(
    FILE,
    JSON.stringify(nextData, null, 2)
  )
}


// ============================================================
// LIVE PHOTO STORAGE
// ============================================================

function readLivePhotos() {

  ensureStorage()

  try {

    const raw = fs.readFileSync(
      LIVE_PHOTO_FILE,
      "utf-8"
    )

    const parsed = JSON.parse(raw)

    return Array.isArray(parsed)
      ? parsed
      : []

  } catch (error) {

    console.error(
      "LIVE PHOTO READ ERROR:",
      error
    )

    fs.writeFileSync(
      LIVE_PHOTO_FILE,
      JSON.stringify([], null, 2)
    )

    return []
  }
}


function writeLivePhotos(items) {

  ensureStorage()

  fs.writeFileSync(
    LIVE_PHOTO_FILE,
    JSON.stringify(items, null, 2)
  )
}


function deletePhotoFile(filename) {

  if (!filename) return

  const filePath = path.join(
    LIVE_PHOTO_DIR,
    filename
  )

  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath)
  }
}


// ============================================================
// LIVE PHOTO CLEANUP
// ============================================================

function cleanupExpiredLivePhotos() {

  const now = Date.now()

  const photos = readLivePhotos()

  const keep = []

  for (const photo of photos) {

    if (
      photo.expiresAt &&
      photo.expiresAt <= now
    ) {

      deletePhotoFile(
        photo.filename
      )

      continue
    }

    keep.push(photo)
  }

  if (keep.length !== photos.length) {

    writeLivePhotos(keep)
  }

  return keep
}


function getMatchLivePhotos(matchId) {

  return cleanupExpiredLivePhotos()
    .filter(
      photo =>
        String(photo.matchId) ===
        String(matchId)
    )
}


function clearMatchLivePhotos(matchId) {

  const photos = readLivePhotos()

  const keep = []

  for (const photo of photos) {

    if (
      String(photo.matchId) ===
      String(matchId)
    ) {

      deletePhotoFile(
        photo.filename
      )

      continue
    }

    keep.push(photo)
  }

  writeLivePhotos(keep)
}


// ============================================================
// IMAGE HELPERS
// ============================================================

function parseDataUrl(input) {

  if (typeof input !== "string") {
    return null
  }

  const match = input.match(
    /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/
  )

  if (!match) {
    return null
  }

  return {
    mimeType: match[1],
    buffer: Buffer.from(
      match[2],
      "base64"
    )
  }
}


function extensionForMimeType(mimeType) {

  if (mimeType === "image/png") {
    return ".png"
  }

  if (mimeType === "image/webp") {
    return ".webp"
  }

  return ".jpg"
}


// ============================================================
// DATA NORMALIZATION
// ============================================================

function normalizeIncomingData(input) {

  const next =
    input &&
    typeof input === "object"
      ? input
      : {}

  return {

    teams:
      Array.isArray(next.teams)
        ? next.teams
        : [],

    players:
      Array.isArray(next.players)
        ? next.players
        : [],

    matches:
      Array.isArray(next.matches)
        ? next.matches
        : [],

    activeTeam:
      typeof next.activeTeam === "string" ||
      next.activeTeam === null
        ? next.activeTeam
        : null,

    teamPasswords:
      next.teamPasswords &&
      typeof next.teamPasswords === "object"
        ? next.teamPasswords
        : {}
  }
}


ensureStorage()


// ============================================================
// TEAM PASSWORDS
// ============================================================

const TEAM_PASSWORDS = {

  "SV Riedmoos U11": "u11",

  "SV Riedmoos U11-2": "u11-2",

  "SV Testhausen": "test"

}


// ============================================================
// LIVE PHOTO LIST
// ============================================================

app.get(
  "/live-photos/:matchId",
  async (req, res) => {

    try {

      const items =
        await withLivePhotoLock(() => {

          return getMatchLivePhotos(
            req.params.matchId
          ).map(photo => ({

            id: photo.id,

            matchId: photo.matchId,

            createdAt: photo.createdAt,

            expiresAt: photo.expiresAt,

            url:
              `/live-photo/${photo.id}`

          }))

        })


      res.json({
        items
      })


    } catch (error) {

      console.error(
        "LIVE PHOTO LIST ERROR:",
        error
      )

      res.status(500).json({
        error:
          "Fehler beim Laden der Bilder"
      })
    }
  }
)


// ============================================================
// SINGLE LIVE PHOTO
// ============================================================

app.get(
  "/live-photo/:id",
  async (req, res) => {

    try {

      const photo =
        await withLivePhotoLock(() => {

          const photos =
            cleanupExpiredLivePhotos()

          return (
            photos.find(
              item =>
                item.id ===
                req.params.id
            ) || null
          )
        })


      if (!photo) {

        return res.status(404).json({
          error:
            "Bild nicht gefunden"
        })
      }


      res.setHeader(
        "Cache-Control",
        "no-store, no-cache, must-revalidate, private"
      )

      res.type(
        photo.mimeType ||
        "image/jpeg"
      )

      res.sendFile(
        path.join(
          LIVE_PHOTO_DIR,
          photo.filename
        )
      )


    } catch (error) {

      console.error(
        "LIVE PHOTO GET ERROR:",
        error
      )

      res.status(500).json({
        error:
          "Fehler beim Laden des Bildes"
      })
    }
  }
)


// ============================================================
// LIVE PHOTO UPLOAD
// ============================================================

app.post(
  "/live-photos/upload",
  async (req, res) => {

    try {

      const {
        matchId,
        imageData
      } = req.body || {}


      if (!matchId || !imageData) {

        return res.status(400).json({
          error:
            "Bild oder Match fehlt"
        })
      }


      const parsed =
        parseDataUrl(imageData)


      if (!parsed) {

        return res.status(400).json({
          error:
            "Ungültiges Bildformat"
        })
      }


      if (
        parsed.buffer.length >
        8 * 1024 * 1024
      ) {

        return res.status(400).json({
          error:
            "Bild ist zu groß"
        })
      }


      // ========================================================
      // AB HIER WIRD DER UPLOAD SERIALISIERT
      // ========================================================

      const result =
        await withLivePhotoLock(() => {

          const data =
            readData()


          const matchExists =
            data.matches.some(
              match =>
                String(match.id) ===
                String(matchId)
            )


          if (!matchExists) {

            const error =
              new Error(
                "MATCH_NOT_FOUND"
              )

            error.code =
              "MATCH_NOT_FOUND"

            throw error
          }


          cleanupExpiredLivePhotos()


          // Eindeutige ID

          const id =
            Date.now().toString(36) +
            Math.random()
              .toString(36)
              .slice(2, 10)


          const ext =
            extensionForMimeType(
              parsed.mimeType
            )


          const filename =
            `${id}${ext}`


          const filePath =
            path.join(
              LIVE_PHOTO_DIR,
              filename
            )


          // Bilddatei schreiben

          fs.writeFileSync(
            filePath,
            parsed.buffer
          )


          // GANZ WICHTIG:
          // Erst jetzt den aktuellsten Stand laden.

          const items =
            readLivePhotos()


          const now =
            Date.now()


          const item = {

            id,

            matchId,

            filename,

            mimeType:
              parsed.mimeType,

            createdAt:
              now,

            expiresAt:
              now +
              LIVE_PHOTO_TTL_MS
          }


          items.push(item)


          writeLivePhotos(
            items
          )


          return item
        })


      res.json({

        ok: true,

        item: {

          id:
            result.id,

          matchId:
            result.matchId,

          createdAt:
            result.createdAt,

          expiresAt:
            result.expiresAt,

          url:
            `/live-photo/${result.id}`
        }
      })


    } catch (error) {

      if (
        error?.code ===
        "MATCH_NOT_FOUND"
      ) {

        return res.status(404).json({
          error:
            "Match nicht gefunden"
        })
      }


      console.error(
        "LIVE PHOTO UPLOAD ERROR:",
        error
      )


      res.status(500).json({
        error:
          "Fehler beim Hochladen"
      })
    }
  }
)


// ============================================================
// CLEAR MATCH PHOTOS
// ============================================================

app.post(
  "/live-photos/clear-match",
  async (req, res) => {

    try {

      const {
        matchId
      } = req.body || {}


      if (!matchId) {

        return res.status(400).json({
          error:
            "Match fehlt"
        })
      }


      await withLivePhotoLock(
        () =>
          clearMatchLivePhotos(
            matchId
          )
      )


      res.json({
        ok: true
      })


    } catch (error) {

      console.error(
        "LIVE PHOTO CLEAR ERROR:",
        error
      )


      res.status(500).json({
        error:
          "Fehler beim Löschen"
      })
    }
  }
)


// ============================================================
// SHARED, PERSISTENT MATCH REACTIONS
// ============================================================

const REACTION_CHOICES = new Set(["❤️", "🔥", "👏", "💪", "😮"])
const MAX_REACTIONS_PER_VISITOR = 1

function readReactions() {
  ensureStorage()
  try {
    const parsed = JSON.parse(fs.readFileSync(REACTIONS_FILE, "utf-8"))
    return {
      visitors: parsed && parsed.visitors && typeof parsed.visitors === "object" ? parsed.visitors : {},
      matches: parsed && parsed.matches && typeof parsed.matches === "object" ? parsed.matches : {}
    }
  } catch (error) {
    console.error("REACTIONS READ ERROR:", error)
    // Do not silently overwrite a corrupt file: surface the error to the route.
    throw error
  }
}

function writeReactions(data) {
  ensureStorage()
  const tempFile = REACTIONS_FILE + ".tmp"
  fs.writeFileSync(tempFile, JSON.stringify(data, null, 2))
  fs.renameSync(tempFile, REACTIONS_FILE)
}

function getReactionVisitor(req) {
  const candidate = String(req.query.visitorId || req.body?.visitorId || "").trim()
  // The ID is a lightweight browser identifier, not authenticated identity.
  return /^[a-zA-Z0-9._:-]{8,160}$/.test(candidate) ? candidate : null
}

function getMatchReactionState(data, matchId) {
  if (!data.matches[String(matchId)]) data.matches[String(matchId)] = { counts: {}, total: 0 }
  const state = data.matches[String(matchId)]
  if (!state.counts || typeof state.counts !== "object") state.counts = {}
  if (!Number.isFinite(state.total)) state.total = Object.values(state.counts).reduce((sum, n) => sum + (Number(n) || 0), 0)
  return state
}

app.get("/reactions/:matchId", async (req, res) => {
  try {
    const visitorId = getReactionVisitor(req)
    if (!visitorId) return res.status(400).json({ error: "Ungültige Besucherkennung" })
    const result = await withReactionsLock(() => {
      const stored = readReactions()
      const match = stored.matches[String(req.params.matchId)] || { counts: {}, total: 0 }
      const visitor = stored.visitors[visitorId] || { totalClicks: 0, lastEmojiByMatch: {} }
      const visitorLastEmoji = visitor.lastEmojiByMatch?.[String(req.params.matchId)] || ""
      return {
        counts: Object.fromEntries([...REACTION_CHOICES].map(emoji => [emoji, Math.max(0, Number(match.counts?.[emoji]) || 0)])),
        // Eine Reaktion pro Besucher und Spiel. Die vorhandene Reaktion darf jederzeit geändert werden.
        remaining: visitorLastEmoji ? 0 : MAX_REACTIONS_PER_VISITOR,
        visitorLastEmoji
      }
    })
    res.setHeader("Cache-Control", "no-store")
    res.json(result)
  } catch (error) {
    console.error("REACTIONS GET ERROR:", error)
    res.status(500).json({ error: "Reaktionen konnten nicht geladen werden" })
  }
})

app.post("/reactions/:matchId", async (req, res) => {
  try {
    const visitorId = getReactionVisitor(req)
    const emoji = req.body?.emoji
    const matchId = String(req.params.matchId || "").trim()
    if (!visitorId) return res.status(400).json({ error: "Ungültige Besucherkennung" })
    if (!matchId || matchId.length > 160) return res.status(400).json({ error: "Ungültiges Spiel" })
    if (!REACTION_CHOICES.has(emoji)) return res.status(400).json({ error: "Ungültige Reaktion" })

    const result = await withReactionsLock(() => {
      const stored = readReactions()
      const current = readData()
      if (!current.matches.some(match => String(match.id) === matchId)) {
        const error = new Error("MATCH_NOT_FOUND")
        error.code = "MATCH_NOT_FOUND"
        throw error
      }
      const visitor = stored.visitors[visitorId] || { totalClicks: 0, lastEmojiByMatch: {} }
      visitor.lastEmojiByMatch = visitor.lastEmojiByMatch && typeof visitor.lastEmojiByMatch === "object" ? visitor.lastEmojiByMatch : {}
      const previousEmoji = visitor.lastEmojiByMatch[matchId]
      const state = getMatchReactionState(stored, matchId)

      // Erster Klick zählt eine Reaktion. Weitere Klicks ersetzen die bestehende Reaktion,
      // ohne den Gesamtzähler des Spiels zu erhöhen.
      if (previousEmoji !== emoji) {
        if (REACTION_CHOICES.has(previousEmoji)) {
          state.counts[previousEmoji] = Math.max(0, (Number(state.counts[previousEmoji]) || 0) - 1)
        }
        state.counts[emoji] = (Number(state.counts[emoji]) || 0) + 1
        state.total = Object.values(state.counts).reduce((sum, count) => sum + (Number(count) || 0), 0)
        visitor.lastEmojiByMatch[matchId] = emoji
        stored.visitors[visitorId] = visitor
        writeReactions(stored)
      }
      return {
        limited: false,
        remaining: 0,
        visitorLastEmoji: visitor.lastEmojiByMatch[matchId] || emoji,
        counts: Object.fromEntries([...REACTION_CHOICES].map(e => [e, Number(state.counts[e]) || 0]))
      }
    })
    res.setHeader("Cache-Control", "no-store")
    res.json({ ok: true, remaining: result.remaining, counts: result.counts })
  } catch (error) {
    if (error?.code === "MATCH_NOT_FOUND") return res.status(404).json({ error: "Spiel nicht gefunden" })
    console.error("REACTIONS POST ERROR:", error)
    res.status(500).json({ error: "Reaktion konnte nicht gespeichert werden" })
  }
})

// ============================================================
// SECURE GUEST LIVE TICKER LINKS
// ============================================================
function readGuestTokens(){ try { return JSON.parse(fs.readFileSync(GUEST_TOKENS_FILE,"utf8")) || {} } catch { return {} } }
function writeGuestTokens(obj){ const tmp=GUEST_TOKENS_FILE+".tmp"; fs.writeFileSync(tmp,JSON.stringify(obj,null,2)); fs.renameSync(tmp,GUEST_TOKENS_FILE) }
function readGuestRequests(){ try { return JSON.parse(fs.readFileSync(GUEST_REQUESTS_FILE,"utf8")) || {} } catch { return {} } }
function writeGuestRequests(obj){ const tmp=GUEST_REQUESTS_FILE+".tmp"; fs.writeFileSync(tmp,JSON.stringify(obj,null,2),{mode:0o600}); fs.renameSync(tmp,GUEST_REQUESTS_FILE) }
function tokenHash(token){ return crypto.createHash("sha256").update(String(token)).digest("hex") }
function safeHashEqual(a,b){ const left=Buffer.from(String(a||"")); const right=Buffer.from(String(b||"")); return left.length===right.length && crypto.timingSafeEqual(left,right) }
function getGuestRecord(token){ if(!token || !/^[A-Za-z0-9_-]{40,80}$/.test(token)) return null; const all=readGuestTokens(); const rec=all[tokenHash(token)]; if(!rec || rec.revoked || Date.now() >= rec.expiresAt) return null; return rec }
function guestMatchData(rec){ const data=readData(); const match=data.matches.find(m=>String(m.id)===String(rec.matchId) && m.team===rec.team); if(!match) return null; return { teams:(data.teams||[]).filter(t=>t.name===rec.team || t===rec.team), players:(data.players||[]).filter(p=>p.team===rec.team), matches:[match], activeTeam:rec.team, teamPasswords:{}, guestName:rec.guestName||"" } }
function guestRequestView(rec){
  const data=readData(), match=data.matches.find(m=>String(m.id)===String(rec.matchId)&&m.team===rec.team)
  if(!match)return null
  const sides=matchSides(match)
  return {id:rec.id,guestName:rec.guestName,team:rec.team,matchId:rec.matchId,home:sides.home,away:sides.away,date:match.date||"",time:match.time||"",status:rec.status,createdAt:rec.createdAt,expiresAt:rec.expiresAt}
}
app.post("/guest-ticker/request",async (req,res)=>{
  try{
    const guestName=String(req.body?.guestName||"").trim().replace(/\s+/g," ")
    const matchId=String(req.body?.matchId||"").trim()
    const requesterSubscription=req.body?.subscription
    if(!guestName||guestName.length>40)return res.status(400).json({error:"Bitte einen Namen mit höchstens 40 Zeichen eingeben"})
    if(!matchId)return res.status(400).json({error:"Spiel fehlt"})
    if(!requesterSubscription||!validPushEndpoint(requesterSubscription.endpoint)||typeof requesterSubscription.keys?.p256dh!=="string"||typeof requesterSubscription.keys?.auth!=="string")return res.status(400).json({error:"Bitte erlaube Push-Mitteilungen, damit dich die Freigabe erreicht"})
    const data=readData(),match=data.matches.find(m=>String(m.id)===matchId)
    if(!match)return res.status(404).json({error:"Spiel nicht gefunden"})
    const now=Date.now(),all=readGuestRequests()
    for(const [key,r] of Object.entries(all))if(r.status==="pending"&&r.expiresAt<=now)delete all[key]
    const pending=Object.values(all).find(r=>r.status==="pending"&&String(r.matchId)===matchId&&r.team===match.team)
    if(pending)return res.status(409).json({error:"Für dieses Spiel liegt bereits eine Anfrage vor"})
    const activeGuest=Object.values(readGuestTokens()).find(r=>String(r.matchId)===matchId&&r.team===match.team&&!r.revoked&&Number(r.expiresAt)>now)
    if(activeGuest)return res.status(409).json({error:activeGuest.guestName?`Dieses Spiel wird bereits von ${activeGuest.guestName} getickert`:`Für dieses Spiel ist bereits ein Gastticker freigegeben`})
    if(Object.values(all).filter(r=>r.status==="pending").length>=100)return res.status(429).json({error:"Im Moment sind zu viele offene Anfragen vorhanden"})
    const id=crypto.randomBytes(32).toString("base64url"),requestKey=crypto.randomBytes(32).toString("base64url")
    const sides=matchSides(match)
    all[tokenHash(id)]={id,requesterHash:tokenHash(requestKey),requesterSubscription,guestName,team:match.team,matchId:match.id,status:"pending",createdAt:now,expiresAt:now+24*60*60*1000}
    writeGuestRequests(all)
    let pushSent=0
    try{
      const adminTargets=readGuestAdminPushSubscriptions().filter(entry=>(entry.teams||[]).includes(match.team))
      pushSent=await sendPush({title:"Gastticker-Anfrage",body:`${guestName} möchte ${match.team} tickern · ${sides.home} – ${sides.away}`,url:`./index.html?guestApproval=${encodeURIComponent(id)}#ticker`,tag:`guest-approval-${id}`},adminTargets,writeGuestAdminPushSubscriptions)
    }catch(error){console.warn("GUEST REQUEST PUSH ERROR:",error.message)}
    res.json({ok:true,requestId:id,requestKey,pushSent:pushSent>0})
  }catch(e){console.error("GUEST TICKER REQUEST",e);res.status(500).json({error:"Anfrage konnte nicht gesendet werden"})}
})
app.get("/guest-ticker/request-status/:matchId",(req,res)=>{
  const matchId=String(req.params.matchId||""),now=Date.now(),all=readGuestRequests()
  let changed=false
  for(const request of Object.values(all))if(request.status==="pending"&&request.expiresAt<=now){request.status="expired";delete request.requesterSubscription;changed=true}
  if(changed)writeGuestRequests(all)
  const pending=Object.values(all).find(request=>request.status==="pending"&&String(request.matchId)===matchId)
  res.setHeader("Cache-Control","no-store")
  res.json({pending:!!pending})
})
app.post("/guest-ticker/request/:id/withdraw",(req,res)=>{
  try{
    const all=readGuestRequests(),key=tokenHash(req.params.id),request=all[key]
    if(!request||request.status!=="pending"||request.expiresAt<=Date.now())return res.status(404).json({ok:false,error:"Die Anfrage ist nicht mehr offen"})
    if(!safeHashEqual(request.requesterHash,tokenHash(req.body?.requestKey||"")))return res.status(403).json({ok:false,error:"Anfrage kann auf diesem Gerät nicht zurückgezogen werden"})
    request.status="withdrawn";request.withdrawnAt=Date.now();delete request.requesterSubscription;writeGuestRequests(all)
    res.setHeader("Cache-Control","no-store");res.json({ok:true})
  }catch(error){console.error("GUEST TICKER WITHDRAW ERROR:",error.message);res.status(500).json({ok:false,error:"Anfrage konnte nicht zurückgezogen werden"})}
})
app.post("/guest-ticker/request/reset",(req,res)=>{
  try{
    const team=String(req.body?.team||""),matchId=String(req.body?.matchId||""),sessionToken=String(req.body?.sessionToken||"")
    const sessions=cleanExpiredTeamSessions(readTeamSessions()),session=sessions[hashTeamSession(sessionToken)]
    writeTeamSessions(sessions)
    if(!team||!session||session.team!==team||session.expiresAt<=Date.now())return res.status(403).json({ok:false,error:"Bitte zuerst als Team anmelden"})
    const match=readData().matches.find(item=>String(item.id)===matchId&&item.team===team)
    if(!match)return res.status(404).json({ok:false,error:"Spiel nicht gefunden"})
    const all=readGuestRequests(),request=Object.values(all).find(item=>item.status==="pending"&&String(item.matchId)===matchId&&item.team===team&&item.expiresAt>Date.now())
    if(!request)return res.json({ok:true,reset:false})
    request.status="withdrawn";request.withdrawnAt=Date.now();request.withdrawnBy="team-admin";delete request.requesterSubscription;writeGuestRequests(all)
    res.setHeader("Cache-Control","no-store");res.json({ok:true,reset:true})
  }catch(error){console.error("GUEST TICKER REQUEST RESET ERROR:",error.message);res.status(500).json({ok:false,error:"Anfrage konnte nicht zurückgesetzt werden"})}
})
app.get("/guest-ticker/request/:id/status",(req,res)=>{
  const all=readGuestRequests(),rec=all[tokenHash(req.params.id)]
  if(!rec||!safeHashEqual(rec.requesterHash,tokenHash(req.query.key||"")))return res.status(404).json({error:"Anfrage nicht gefunden"})
  if(rec.status==="pending"&&rec.expiresAt<=Date.now()){rec.status="expired";delete rec.requesterSubscription;writeGuestRequests(all)}
  res.setHeader("Cache-Control","no-store")
  res.json({status:rec.status,...(rec.status==="approved"?{token:rec.guestToken}:{})})
})
app.get("/guest-ticker/request/:id",(req,res)=>{
  const rec=readGuestRequests()[tokenHash(req.params.id)]
  if(!rec||rec.status!=="pending"||rec.expiresAt<=Date.now())return res.status(404).json({error:"Diese Anfrage ist nicht mehr offen"})
  const view=guestRequestView(rec);if(!view)return res.status(404).json({error:"Spiel nicht gefunden"})
  res.setHeader("Cache-Control","no-store");res.json(view)
})
app.post("/guest-ticker/request/:id/approve",async (req,res)=>{
  try{
    const all=readGuestRequests(),key=tokenHash(req.params.id),rec=all[key]
    if(!rec||rec.status!=="pending"||rec.expiresAt<=Date.now())return res.status(404).json({error:"Diese Anfrage ist nicht mehr offen"})
    const data=readData(),saved=TEAM_PASSWORDS[rec.team]??data.teamPasswords?.[rec.team]
    if(saved===undefined||req.body?.password!==saved)return res.status(403).json({error:"Team-Passwort stimmt nicht"})
    const match=data.matches.find(m=>String(m.id)===String(rec.matchId)&&m.team===rec.team)
    if(!match)return res.status(404).json({error:"Spiel nicht gefunden"})
    const tokens=readGuestTokens(),now=Date.now()
    if(Object.values(tokens).some(r=>String(r.matchId)===String(rec.matchId)&&r.team===rec.team&&!r.revoked&&Number(r.expiresAt)>now))return res.status(409).json({error:"Für dieses Spiel ist bereits ein Gastticker aktiv"})
    const token=crypto.randomBytes(32).toString("base64url"),expiresAt=now+7*24*60*60*1000
    tokens[tokenHash(token)]={matchId:match.id,team:rec.team,guestName:rec.guestName,expiresAt,createdAt:Date.now(),revoked:false}
    writeGuestTokens(tokens);rec.status="approved";rec.guestToken=token;rec.approvedAt=Date.now();rec.expiresAt=expiresAt;writeGuestRequests(all)
    let pushSent=false
    if(rec.requesterSubscription){
      try{
        const sides=matchSides(match)
        pushSent=(await sendPush({type:"guest-ticker-approved",title:"Gastticker freigegeben",body:`Du darfst ${rec.team} tickern · ${sides.home} – ${sides.away}`,url:`./index.html?guestTicker=${encodeURIComponent(token)}#ticker`,tag:`guest-ticker-approved-${rec.id}`},[{subscription:rec.requesterSubscription}],()=>{},24*60*60))>0
      }catch(error){console.warn("GUEST TICKER APPROVAL PUSH ERROR:",error.message)}
    }
    rec.approvalPushSent=pushSent;rec.approvalPushAttemptedAt=Date.now();delete rec.requesterSubscription;writeGuestRequests(all)
    res.json({ok:true,pushSent})
  }catch(e){console.error("GUEST TICKER APPROVE",e);res.status(500).json({error:"Anfrage konnte nicht freigegeben werden"})}
})
app.post("/guest-ticker/request/:id/reject",(req,res)=>{
  try{
    const all=readGuestRequests(),key=tokenHash(req.params.id),rec=all[key]
    if(!rec||rec.status!=="pending"||rec.expiresAt<=Date.now())return res.status(404).json({error:"Diese Anfrage ist nicht mehr offen"})
    const data=readData(),saved=TEAM_PASSWORDS[rec.team]??data.teamPasswords?.[rec.team]
    if(saved===undefined||req.body?.password!==saved)return res.status(403).json({error:"Team-Passwort stimmt nicht"})
    rec.status="rejected";rec.rejectedAt=Date.now();delete rec.requesterSubscription;writeGuestRequests(all);res.json({ok:true})
  }catch(e){console.error("GUEST TICKER REJECT",e);res.status(500).json({error:"Anfrage konnte nicht abgelehnt werden"})}
})
app.post("/guest-ticker/create", (req,res)=>{
  try {
    const {team,password,matchId,expiresAt}=req.body||{}; const data=readData();
    const saved=TEAM_PASSWORDS[team] ?? data.teamPasswords?.[team];
    if(!team || saved===undefined || password!==saved) return res.status(403).json({error:"Team-Passwort stimmt nicht"});
    const match=data.matches.find(m=>String(m.id)===String(matchId) && m.team===team);
    if(!match) return res.status(404).json({error:"Spiel nicht gefunden"});
    const pendingRequest=Object.values(readGuestRequests()).find(r=>r.status==="pending"&&String(r.matchId)===String(matchId)&&r.team===team)
    if(pendingRequest)return res.status(409).json({error:`Für dieses Spiel wartet bereits die Anfrage von ${pendingRequest.guestName}`})
    const expiry=Number(expiresAt); if(!Number.isFinite(expiry) || expiry<=Date.now() || expiry>Date.now()+8*24*60*60*1000) return res.status(400).json({error:"Ablauf muss innerhalb der nächsten 7 Tage liegen"});
    const token=crypto.randomBytes(32).toString("base64url"); const all=readGuestTokens();
    // Ein aktiver Gastlink pro Spiel; neu erstellen ersetzt den vorherigen.
    for(const [key,r] of Object.entries(all)) if(String(r.matchId)===String(matchId) && r.team===team) r.revoked=true;
    all[tokenHash(token)]={matchId:match.id,team,expiresAt:expiry,createdAt:Date.now(),revoked:false}; writeGuestTokens(all);
    res.json({ok:true,token,expiresAt:expiry});
  } catch(e){ console.error("GUEST LINK CREATE",e); res.status(500).json({error:"Gastlink konnte nicht erstellt werden"}) }
});
app.post("/guest-ticker/revoke", (req,res)=>{
  try { const {team,password,matchId}=req.body||{}; const data=readData(); const saved=TEAM_PASSWORDS[team] ?? data.teamPasswords?.[team]; if(saved===undefined || password!==saved) return res.status(403).json({error:"Team-Passwort stimmt nicht"}); const all=readGuestTokens(); let n=0; for(const r of Object.values(all)) if(String(r.matchId)===String(matchId)&&r.team===team&&!r.revoked){r.revoked=true;n++} writeGuestTokens(all); res.json({ok:true,revoked:n}) } catch(e){res.status(500).json({error:"Gastlink konnte nicht widerrufen werden"})}
});
app.get("/guest-ticker/:token", (req,res)=>{ const rec=getGuestRecord(req.params.token); if(!rec) return res.status(410).json({error:"Gastlink ungültig oder abgelaufen"}); const data=guestMatchData(rec); if(!data) return res.status(404).json({error:"Spiel nicht gefunden"}); res.setHeader("Cache-Control","no-store"); res.json({...data,guestExpiresAt:rec.expiresAt}) });
app.post("/guest-ticker/:token/update", (req,res)=>{
  try {
    const rec=getGuestRecord(req.params.token); if(!rec) return res.status(410).json({error:"Gastlink ungültig oder abgelaufen"});
    const incoming=req.body||{}; const allowedState=["startTime","pausedAt","pausedTotal","period","phase","periodStartAt","periodPausedAt","periodPausedTotal","completed"];
    if(!incoming.liveState || typeof incoming.liveState!=="object" || !Array.isArray(incoming.events)) return res.status(400).json({error:"Ungültige Live-Daten"});
    const data=readData(); const match=data.matches.find(m=>String(m.id)===String(rec.matchId)&&m.team===rec.team); if(!match) return res.status(404).json({error:"Spiel nicht gefunden"});
    const oldEvents=Array.isArray(match.events)?match.events:[]; const next=incoming.events;
    // Gastticker darf neue Ereignisse hinzufügen oder genau einen vorhandenen Eintrag
    // über das X löschen. Andere Änderungen an bestehenden Ereignissen bleiben gesperrt.
    if(next.length===oldEvents.length+1){
      if(oldEvents.some((ev,i)=>JSON.stringify(ev)!==JSON.stringify(next[i]))) return res.status(403).json({error:"Gastzugriff darf bestehende Ereignisse nicht ändern"});
      const ev=next[next.length-1];
      const types=new Set(["goal","goalAgainst","ownGoal","yellow","red","substitution","sub","penalty"]);
      if(!ev || !types.has(ev.type) || !Number.isFinite(Number(ev.minute)) || Object.keys(ev).length>24) return res.status(400).json({error:"Ungültiges Live-Ereignis"});
    } else if(next.length===oldEvents.length-1){
      let skipped=false, j=0;
      for(let i=0;i<oldEvents.length;i++){
        if(j<next.length && JSON.stringify(oldEvents[i])===JSON.stringify(next[j])){ j++; continue; }
        if(skipped) return res.status(403).json({error:"Gastzugriff darf nur einen Live-Eintrag auf einmal löschen"});
        skipped=true;
      }
      if(!skipped || j!==next.length) return res.status(403).json({error:"Gastzugriff darf bestehende Ereignisse nicht ändern"});
    } else if(next.length!==oldEvents.length || oldEvents.some((ev,i)=>JSON.stringify(ev)!==JSON.stringify(next[i]))) {
      return res.status(403).json({error:"Gastzugriff darf bestehende Ereignisse nicht ändern oder löschen"});
    }
    const previous={...match,liveState:{...(match.liveState||{})},events:oldEvents};
    const state={...(match.liveState||{})}; for(const key of allowedState) if(Object.prototype.hasOwnProperty.call(incoming.liveState,key)) state[key]=incoming.liveState[key];
    if(state.startTime!==null && state.startTime!==undefined && !Number.isFinite(Number(state.startTime))) return res.status(400).json({error:"Ungültiger Timer"});
    if(state.pausedAt!==null && state.pausedAt!==undefined && !Number.isFinite(Number(state.pausedAt))) return res.status(400).json({error:"Ungültige Pause"});
    if(!Number.isInteger(Number(state.period)) || Number(state.period)<1 || Number(state.period)>4) return res.status(400).json({error:"Ungültiges Viertel"});
    match.liveState=state; match.events=next; const tmp=FILE+".tmp"; fs.writeFileSync(tmp,JSON.stringify(data,null,2)); fs.renameSync(tmp,FILE); notifyMatchChanges(previous,match); res.json({ok:true});
  } catch(e){ console.error("GUEST TICKER UPDATE",e); res.status(500).json({error:"Live-Ticker konnte nicht gespeichert werden"}) }
});

// ============================================================
// DATA
// ============================================================

app.get(
  "/data",
  async (req, res) => {

    try {

      const data =
        await withLivePhotoLock(() => {

          cleanupExpiredLivePhotos()

          return readData()
        })


      res.json(data)


    } catch (err) {

      console.error(
        "GET ERROR:",
        err
      )


      res.status(500).json({
        error:
          "Fehler beim Laden"
      })
    }
  }
)

app.get("/push/public-key",(req,res)=>{
  try{
    const keys=configurePush()
    res.setHeader("Cache-Control","no-store")
    res.json({enabled:true,publicKey:keys.publicKey})
  }catch(error){
    console.error("PUSH CONFIG ERROR:",error.message)
    res.status(503).json({enabled:false,error:"Push-Mitteilungen sind aktuell nicht verfügbar"})
  }
})

app.post("/push/subscribe",(req,res)=>{
  try{
    const subscription=req.body?.subscription||req.body
    if(!subscription || !validPushEndpoint(subscription.endpoint) || typeof subscription.keys?.p256dh!=="string" || typeof subscription.keys?.auth!=="string") return res.status(400).json({ok:false,error:"Ungültige Geräte-Anmeldung"})
    configurePush()
    const subscriptions=readPushSubscriptions()
    const existing=subscriptions.findIndex(entry=>entry.subscription?.endpoint===subscription.endpoint)
    const entry={subscription,createdAt:Date.now()}
    if(existing>=0)subscriptions[existing]=entry;else subscriptions.push(entry)
    writePushSubscriptions(subscriptions)
    res.json({ok:true})
  }catch(error){
    console.error("PUSH SUBSCRIBE ERROR:",error.message)
    res.status(500).json({ok:false,error:"Benachrichtigungen konnten nicht aktiviert werden"})
  }
})

app.delete("/push/subscribe",(req,res)=>{
  try{
    const endpoint=String(req.body?.endpoint||"")
    if(!validPushEndpoint(endpoint))return res.status(400).json({ok:false,error:"Ungültige Geräte-Anmeldung"})
    const subscriptions=readPushSubscriptions().filter(entry=>entry.subscription?.endpoint!==endpoint)
    writePushSubscriptions(subscriptions)
    res.json({ok:true})
  }catch(error){
    console.error("PUSH UNSUBSCRIBE ERROR:",error.message)
    res.status(500).json({ok:false,error:"Benachrichtigungen konnten nicht deaktiviert werden"})
  }
})

app.post("/push/reminders",(req,res)=>{
  try{
    const subscription=req.body?.subscription
    const matchId=String(req.body?.matchId||"").slice(0,100)
    const kickoffAt=Number(req.body?.kickoffAt)
    const team=String(req.body?.team||"").slice(0,100)
    const opponent=String(req.body?.opponent||"").slice(0,100)
    const location=String(req.body?.location||"").slice(0,120)
    const sides={home:String(req.body?.home||team).slice(0,100),away:String(req.body?.away||opponent).slice(0,100)}
    if(!matchId||!subscription||!validPushEndpoint(subscription.endpoint)||typeof subscription.keys?.p256dh!=="string"||typeof subscription.keys?.auth!=="string")return res.status(400).json({ok:false,error:"Ungültige Geräte-Anmeldung"})
    if(!Number.isFinite(kickoffAt)||kickoffAt<Date.now()+60*60*1000||kickoffAt>Date.now()+370*24*60*60*1000)return res.status(400).json({ok:false,error:"Die Erinnerung muss mindestens eine Stunde vor dem Anpfiff gesetzt werden."})
    configurePush()
    const reminders=readNextGameReminders()
    const endpoint=subscription.endpoint
    const existingIndex=reminders.findIndex(entry=>entry.matchId===matchId&&entry.subscription?.endpoint===endpoint)
    if(existingIndex<0&&reminders.length>=500)return res.status(429).json({ok:false,error:"Es sind gerade zu viele Erinnerungen vorgemerkt."})
    if(existingIndex<0&&reminders.filter(entry=>entry.subscription?.endpoint===endpoint).length>=20)return res.status(429).json({ok:false,error:"Für dieses Gerät sind bereits 20 Erinnerungen vorgemerkt."})
    const entry={id:crypto.randomUUID(),matchId,kickoffAt,sendAt:kickoffAt-60*60*1000,team,opponent,location,sides,subscription,createdAt:Date.now(),attempts:0}
    if(existingIndex>=0)reminders[existingIndex]=entry
    else reminders.push(entry)
    writeNextGameReminders(reminders)
    res.json({ok:true,sendAt:entry.sendAt})
  }catch(error){
    console.error("NEXT GAME REMINDER SAVE ERROR:",error.message)
    res.status(500).json({ok:false,error:"Die Push-Erinnerung konnte nicht gespeichert werden."})
  }
})

app.delete("/push/reminders",(req,res)=>{
  try{
    const matchId=String(req.body?.matchId||"").slice(0,100),endpoint=String(req.body?.endpoint||"")
    if(!matchId||!validPushEndpoint(endpoint))return res.status(400).json({ok:false,error:"Ungültige Erinnerung"})
    writeNextGameReminders(readNextGameReminders().filter(entry=>entry.matchId!==matchId||entry.subscription?.endpoint!==endpoint))
    res.json({ok:true})
  }catch(error){
    console.error("NEXT GAME REMINDER CANCEL ERROR:",error.message)
    res.status(500).json({ok:false,error:"Die Erinnerung konnte nicht entfernt werden."})
  }
})

app.post("/push/guest-admin/subscribe",(req,res)=>{
  try{
    const subscription=req.body?.subscription,team=String(req.body?.team||""),sessionToken=String(req.body?.sessionToken||"")
    if(!subscription||!validPushEndpoint(subscription.endpoint)||typeof subscription.keys?.p256dh!=="string"||typeof subscription.keys?.auth!=="string")return res.status(400).json({ok:false,error:"Ungültige Geräte-Anmeldung"})
    const sessions=cleanExpiredTeamSessions(readTeamSessions()),session=sessions[hashTeamSession(sessionToken)]
    writeTeamSessions(sessions)
    if(!team||!session||session.team!==team||session.expiresAt<=Date.now())return res.status(403).json({ok:false,error:"Bitte zuerst als Team anmelden"})
    configurePush()
    const entries=readGuestAdminPushSubscriptions(),existing=entries.find(entry=>entry.subscription?.endpoint===subscription.endpoint)
    if(existing){existing.subscription=subscription;existing.teams=[...new Set([...(existing.teams||[]),team])];existing.updatedAt=Date.now()}
    else entries.push({subscription,teams:[team],createdAt:Date.now()})
    writeGuestAdminPushSubscriptions(entries)
    res.json({ok:true,teams:existing?.teams||[team]})
  }catch(error){console.error("GUEST ADMIN PUSH SUBSCRIBE ERROR:",error.message);res.status(500).json({ok:false,error:"Anfragen-Push konnte nicht gekoppelt werden"})}
})

app.post("/push/guest-admin/resend",async (req,res)=>{
  try{
    const team=String(req.body?.team||""),sessionToken=String(req.body?.sessionToken||"")
    const sessions=cleanExpiredTeamSessions(readTeamSessions()),session=sessions[hashTeamSession(sessionToken)]
    writeTeamSessions(sessions)
    if(!team||!session||session.team!==team||session.expiresAt<=Date.now())return res.status(403).json({ok:false,error:"Bitte zuerst als Team anmelden"})

    const now=Date.now(),requests=readGuestRequests()
    let changed=false
    for(const request of Object.values(requests)){
      if(request.status==="pending"&&request.expiresAt<=now){request.status="expired";changed=true}
    }
    if(changed)writeGuestRequests(requests)
    const pending=Object.values(requests).filter(request=>request.status==="pending"&&request.team===team)
    if(!pending.length)return res.json({ok:true,requests:0,pushes:0})

    const targets=readGuestAdminPushSubscriptions().filter(entry=>(entry.teams||[]).includes(team))
    if(!targets.length)return res.status(409).json({ok:false,error:"Für dieses Team ist auf keinem Admin-Gerät der Anfragen-Push eingerichtet"})
    let pushes=0
    for(const request of pending){
      const details=guestRequestView(request)
      if(!details)continue
      pushes+=await sendPush({title:"Gastticker-Anfrage",body:`${details.guestName} möchte ${team} tickern · ${details.home} – ${details.away}`,url:`./index.html?guestApproval=${encodeURIComponent(request.id)}#ticker`,tag:`guest-approval-${request.id}`},targets,writeGuestAdminPushSubscriptions)
    }
    res.setHeader("Cache-Control","no-store")
    res.json({ok:true,requests:pending.length,pushes})
  }catch(error){console.error("GUEST ADMIN PUSH RESEND ERROR:",error.message);res.status(500).json({ok:false,error:"Anfragen konnten nicht erneut gesendet werden"})}
})

app.delete("/push/guest-admin/subscribe",(req,res)=>{
  try{
    const endpoint=String(req.body?.endpoint||""),team=String(req.body?.team||""),password=req.body?.password
    if(!validPushEndpoint(endpoint))return res.status(400).json({ok:false,error:"Ungültige Geräte-Anmeldung"})
    const data=readData(),saved=TEAM_PASSWORDS[team]??data.teamPasswords?.[team]
    if(!team||saved===undefined||password!==saved)return res.status(403).json({ok:false,error:"Team-Passwort stimmt nicht"})
    const entries=readGuestAdminPushSubscriptions().flatMap(entry=>{
      if(entry.subscription?.endpoint!==endpoint)return [entry]
      const teams=(entry.teams||[]).filter(value=>value!==team)
      return teams.length?[{...entry,teams}]:[]
    })
    writeGuestAdminPushSubscriptions(entries);res.json({ok:true})
  }catch(error){console.error("GUEST ADMIN PUSH UNSUBSCRIBE ERROR:",error.message);res.status(500).json({ok:false,error:"Anfragen-Push konnte nicht getrennt werden"})}
})

// Small, read-only public views keep credentials and internal team data out of
// the standalone roster and fixture pages.
app.get("/public/teams", (req, res) => {
  try {
    const data = readData()
    const teams = (Array.isArray(data.teams) ? data.teams : [])
      .map(team => typeof team === "string" ? team : team?.name)
      .filter(name => typeof name === "string" && name.trim())
    const knownTeams = new Set(teams)
    const players = (Array.isArray(data.players) ? data.players : [])
      .filter(player => player && knownTeams.has(player.team) && String(player.name || "").trim())
      .map(player => ({ team: player.team, name: String(player.name).trim(), position: String(player.pos || player.position || "").trim().toUpperCase() }))
    res.setHeader("Cache-Control", "no-store")
    res.json({ teams, players })
  } catch (error) {
    console.error("PUBLIC TEAMS ERROR:", error)
    res.status(500).json({ error: "Kader konnten nicht geladen werden" })
  }
})

app.get("/public/schedule", (req, res) => {
  try {
    const data = readData()
    const matches = (Array.isArray(data.matches) ? data.matches : []).filter(match => !match?.quickGame).map(match => {
      const events = Array.isArray(match?.events) ? match.events : []
      const goalsFor = events.filter(event => event?.type === "goal" || (event?.type === "ownGoal" && event?.ownGoalResult === "forUs")).length
      const goalsAgainst = events.filter(event => event?.type === "goalAgainst" || (event?.type === "ownGoal" && event?.ownGoalResult === "againstUs")).length
      const isAway = match?.homeAway === "away"
      const isCompleted = isMatchCompleted(match)
      return {
        id: String(match?.id ?? ""), team: String(match?.team || ""), opponent: String(match?.opponent || ""),
        date: String(match?.date || ""), time: String(match?.time || ""), location: String(match?.location || ""),
        homeAway: isAway ? "away" : "home", mode: String(match?.mode || ""), completed: isCompleted,
        score: isCompleted ? { home: isAway ? goalsAgainst : goalsFor, away: isAway ? goalsFor : goalsAgainst } : null
      }
    }).filter(match => match.team && match.date)
    res.setHeader("Cache-Control", "no-store")
    res.json({ matches })
  } catch (error) {
    console.error("PUBLIC SCHEDULE ERROR:", error)
    res.status(500).json({ error: "Spielplan konnte nicht geladen werden" })
  }
})

app.get("/public/season", (req, res) => {
  try {
    const data = readData()
    const registeredTeams = (Array.isArray(data.teams) ? data.teams : [])
      .map(team => typeof team === "string" ? team : team?.name)
      .filter(name => typeof name === "string" && name.trim())
    const allMatches = (Array.isArray(data.matches) ? data.matches : []).filter(match => !match?.quickGame)
    const teams = [...new Set([
      ...registeredTeams,
      ...allMatches.map(match => String(match?.team || "").trim()).filter(Boolean)
    ])]
    const players = new Map(teams.map(team => [team, new Map()]))
    const summaries = new Map(teams.map(team => [team, {
      team, played: 0, wins: 0, draws: 0, losses: 0,
      goalsFor: 0, goalsAgainst: 0, points: 0, form: [], matches: []
    }]))

    for (const match of allMatches) {
      const team = String(match?.team || "")
      if (!summaries.has(team)) continue
      const events = Array.isArray(match?.events) ? match.events : []
      // Do not count an in-progress match as a completed season result.
      const isCompleted = isMatchCompleted(match)
      const teamScorers = players.get(team)
      const summary = summaries.get(team)
      const goalsFor = events.filter(event => event?.type === "goal" || (event?.type === "ownGoal" && event.ownGoalResult === "forUs")).length
      const goalsAgainst = events.filter(event => event?.type === "goalAgainst" || (event?.type === "ownGoal" && event.ownGoalResult === "againstUs")).length
      const matchEntry = {
        id: String(match?.id ?? ""), date: String(match?.date || ""), time: String(match?.time || ""),
        result: null, scheduled: !isCompleted, opponent: String(match?.opponent || "Gegner offen"),
        homeAway: match?.homeAway === "away" ? "away" : "home",
        goalsFor: isCompleted ? goalsFor : null, goalsAgainst: isCompleted ? goalsAgainst : null
      }
      summary.matches.push(matchEntry)
      if (!isCompleted) continue
      for (const event of events) {
        if (event?.type !== "goal") continue
        const name = String(event.player || "").trim()
        if (!name) continue
        const scorer = teamScorers.get(name) || { goals: 0, matches: [] }
        scorer.goals += 1
        scorer.matches.push({
          matchId: String(match?.id ?? ""), date: String(match?.date || ""), time: String(match?.time || ""),
          opponent: String(match?.opponent || "Gegner offen"), homeAway: match?.homeAway === "away" ? "away" : "home",
          minute: event.minute ?? null, clockSeconds: event.clockSeconds ?? null, period: event.period ?? null,
          score: isCompleted ? { home: match?.homeAway === "away" ? goalsAgainst : goalsFor, away: match?.homeAway === "away" ? goalsFor : goalsAgainst } : null
        })
        teamScorers.set(name, scorer)
      }
      const result = goalsFor > goalsAgainst ? "S" : goalsFor < goalsAgainst ? "N" : "U"
      matchEntry.result = result
      matchEntry.scheduled = false
      summary.played += 1
      summary.goalsFor += goalsFor
      summary.goalsAgainst += goalsAgainst
      if (result === "S") { summary.wins += 1; summary.points += 3 }
      else if (result === "U") { summary.draws += 1; summary.points += 1 }
      else summary.losses += 1
    }

    const rows = [...summaries.values()].map(summary => {
      const orderedMatches = [...summary.matches].sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`))
      const form = orderedMatches.filter(match => match.result).slice(-5).map(match => match.result)
      const teamScorers = [...(players.get(summary.team) || new Map())]
        .map(([name, scorer]) => ({ name, goals: scorer.goals, matches: scorer.matches }))
        .sort((a, b) => b.goals - a.goals || a.name.localeCompare(b.name, "de"))
      return {
        team: summary.team, played: summary.played, wins: summary.wins, draws: summary.draws,
        losses: summary.losses, goalsFor: summary.goalsFor, goalsAgainst: summary.goalsAgainst,
        goalDiff: summary.goalsFor - summary.goalsAgainst, points: summary.points, form, scorers: teamScorers,
        matches: orderedMatches.reverse()
      }
    })
    res.setHeader("Cache-Control", "no-store")
    res.json({ teams, rows })
  } catch (error) {
    console.error("PUBLIC SEASON ERROR:", error)
    res.status(500).json({ error: "Saisonstatistik konnte nicht geladen werden" })
  }
})


// ============================================================
// SAVE
// ============================================================

// Live-Ticker speichern: nur das betroffene Spiel aus dem aktuellen
// Serverstand aktualisieren. Ein kompletter Browser-Snapshot kann sonst
// Änderungen eines parallel getickerten Spiels zurücksetzen.
app.post("/live-update/:matchId", (req, res) => {
  try {
    const matchId = String(req.params.matchId || "").trim()
    const incoming = req.body || {}
    if (!matchId || !incoming.liveState || typeof incoming.liveState !== "object" || !Array.isArray(incoming.events)) {
      return res.status(400).json({ error: "Ungültige Live-Daten" })
    }

    const data = readData()
    const match = data.matches.find(item => String(item.id) === matchId)
    if (!match) return res.status(404).json({ error: "Spiel nicht gefunden" })
    if(match.quickGame){
      const token=String(req.headers["x-team-session"]||"")
      if(!validTeamSession(match.team,token)) return res.status(403).json({error:"Teamzugang für dieses Schnellspiel ist abgelaufen"})
    }

    const previous={...match,liveState:{...(match.liveState||{})},events:Array.isArray(match.events)?[...match.events]:[]}
    match.liveState = incoming.liveState
    match.events = incoming.events
    const tempFile = FILE + ".tmp"
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2))
    fs.renameSync(tempFile, FILE)
    notifyMatchChanges(previous,match)
    res.json({ status: "ok" })
  } catch (err) {
    console.error("LIVE UPDATE ERROR:", err)
    res.status(500).json({ error: "Live-Ticker konnte nicht gespeichert werden" })
  }
})

const ipLog = {}


function getIP(req) {

  return (
    req.headers[
      "x-forwarded-for"
    ]?.split(",")[0] ||
    req.socket.remoteAddress
  )
}


app.post(
  "/save",
  async (req, res) => {

    try {

      // Auch das Cleanup darf nicht
      // parallel zu einem Foto-Upload laufen.

      await withLivePhotoLock(
        () =>
          cleanupExpiredLivePhotos()
      )


      const incoming =
        normalizeIncomingData(
          req.body
        )


      if (
        !incoming ||
        typeof incoming !==
        "object"
      ) {

        return res.status(400).json({
          error:
            "Ungültige Daten"
        })
      }


      const current =
        readData()


      const oldTeams =
        current.teams?.length || 0


      const newTeams =
        incoming.teams?.length || 0


      const diff =
        newTeams -
        oldTeams


      // Nur prüfen,
      // wenn neue Teams dazukommen.

      if (diff > 0) {

        const ip =
          getIP(req)


        const now =
          Date.now()


        if (!ipLog[ip]) {

          ipLog[ip] = {

            timestamps: [],

            last: 0
          }
        }


        let entry =
          ipLog[ip]


        // 5 Sekunden Cooldown

        if (
          now -
          entry.last <
          5000
        ) {

          return res.json({
            error:
              "⏳ Bitte kurz warten"
          })
        }


        entry.last =
          now


        // Alte Einträge entfernen

        entry.timestamps =
          entry.timestamps.filter(
            t =>
              now - t <
              3600000
          )


        // Limit

        if (
          entry.timestamps.length +
          diff >
          1
        ) {

          return res.json({
            error:
              "🚫 Limit erreicht (max 1 Team / Stunde)"
          })
        }


        for (
          let i = 0;
          i < diff;
          i++
        ) {

          entry.timestamps.push(
            now
          )
        }
      }


      const nextData = {

        ...incoming,

        teamPasswords: {

          ...current.teamPasswords,

          ...incoming.teamPasswords
        }
      }


      writeData(
        nextData
      )

      const previousMatches=new Map((current.matches||[]).map(match=>[String(match.id),match]))
      for(const match of nextData.matches||[]) notifyMatchChanges(previousMatches.get(String(match.id)),match)


      console.log(
        "Daten gespeichert"
      )


      res.json({
        status:
          "ok"
      })


    } catch (err) {

      console.error(
        "SAVE ERROR:",
        err
      )


      res.status(500).json({
        error:
          "Fehler beim Speichern"
      })
    }
  }
)


// ============================================================
// TIME-LIMITED TEAM SESSIONS
// ============================================================

function readTeamSessions(){
  ensureStorage();
  try { const parsed=JSON.parse(fs.readFileSync(TEAM_SESSIONS_FILE,"utf8")); return parsed && typeof parsed==="object" ? parsed : {}; }
  catch { return {}; }
}
function writeTeamSessions(sessions){
  ensureStorage(); fs.writeFileSync(TEAM_SESSIONS_FILE, JSON.stringify(sessions,null,2));
}
function hashTeamSession(token){ return crypto.createHash("sha256").update(String(token)).digest("hex"); }
function validTeamPassword(team,password){
  const current=readData();
  const saved=TEAM_PASSWORDS[team] ?? current.teamPasswords?.[team];
  return saved !== undefined && password === saved;
}
function cleanExpiredTeamSessions(sessions, now=Date.now()){
  for(const [hash,session] of Object.entries(sessions)) if(!session || !Number.isFinite(session.expiresAt) || session.expiresAt<=now) delete sessions[hash];
  return sessions;
}
function validTeamSession(team,token){
  if(typeof team!=="string"||!team.trim()||typeof token!=="string"||!token)return false;
  const sessions=cleanExpiredTeamSessions(readTeamSessions());
  const session=sessions[hashTeamSession(token)];
  writeTeamSessions(sessions);
  return session?.team===team;
}

app.post("/quick-game/create",(req,res)=>{
  try{
    const body=req.body||{};
    const team=String(body.team||"").trim();
    const opponent=String(body.opponent||"").trim().slice(0,80);
    const durationMinutes=Number(body.durationMinutes);
    const now=new Date();
    const date=String(body.date||now.toISOString().slice(0,10)).slice(0,10);
    const time=String(body.time||`${String(now.getHours()).padStart(2,"0")}:${String(now.getMinutes()).padStart(2,"0")}`).slice(0,5);
    if(!validTeamSession(team,String(body.token||"")))return res.status(403).json({ok:false,error:"Bitte mit dem Teamzugang anmelden"});
    if(!opponent)return res.status(400).json({ok:false,error:"Bitte einen Gegner eintragen"});
    if(!Number.isInteger(durationMinutes)||durationMinutes<1||durationMinutes>90)return res.status(400).json({ok:false,error:"Spielzeit muss zwischen 1 und 90 Minuten liegen"});
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))return res.status(400).json({ok:false,error:"Ungültige Spielzeit oder Datum"});
    const data=readData();
    const activeQuickGame=data.matches.find(match=>match?.quickGame&&match.team===team&&!match.liveState?.completed);
    if(activeQuickGame)return res.status(409).json({ok:false,error:"Für dieses Team läuft bereits ein Schnellspiel"});
    const match={
      id:`quick_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
      team,opponent,date,time,
      location:String(body.location||"").trim().slice(0,100),homeAway:body.homeAway==="away"?"away":"home",
      mode:"quick",quickGame:true,quickDurationMinutes:durationMinutes,
      events:[],squad:[],lineup:[],bench:[],
      liveState:{startTime:null,pausedAt:null,pausedTotal:0,period:1,phase:"regular",periodStartAt:null,periodPausedAt:null,periodPausedTotal:0,completed:false}
    };
    data.matches.push(match);
    const tempFile=FILE+".tmp";fs.writeFileSync(tempFile,JSON.stringify(data,null,2));fs.renameSync(tempFile,FILE);
    res.setHeader("Cache-Control","no-store");res.json({ok:true,match});
  }catch(error){console.error("QUICK GAME CREATE ERROR",error);res.status(500).json({ok:false,error:"Schnellspiel konnte nicht angelegt werden"});}
});

app.post("/quick-game/:matchId/end",(req,res)=>{
  try{
    const matchId=String(req.params.matchId||"").trim();
    const data=readData();
    const index=data.matches.findIndex(match=>String(match?.id)===matchId&&match?.quickGame);
    if(index<0)return res.status(404).json({ok:false,error:"Schnellspiel wurde bereits beendet"});
    const match=data.matches[index];
    if(!validTeamSession(match.team,String(req.body?.token||"")))return res.status(403).json({ok:false,error:"Teamzugang für dieses Schnellspiel ist abgelaufen"});
    const own=(match.events||[]).filter(event=>event?.type==="goal"||(event?.type==="ownGoal"&&event.ownGoalResult==="forUs")).length;
    const opponent=(match.events||[]).filter(event=>event?.type==="goalAgainst"||(event?.type==="ownGoal"&&event.ownGoalResult==="againstUs")).length;
    const score=match.homeAway==="away"?{home:opponent,away:own}:{home:own,away:opponent};
    data.matches.splice(index,1);
    const tempFile=FILE+".tmp";fs.writeFileSync(tempFile,JSON.stringify(data,null,2));fs.renameSync(tempFile,FILE);
    res.setHeader("Cache-Control","no-store");res.json({ok:true,score});
  }catch(error){console.error("QUICK GAME END ERROR",error);res.status(500).json({ok:false,error:"Schnellspiel konnte nicht beendet werden"});}
});

app.post("/team-session/login", (req,res)=>{
  try{
    const {team,password,durationHours}=req.body||{};
    const allowed=[1,6,24,168,720];
    const hours=Number(durationHours);
    if(typeof team!=="string" || !team.trim() || !allowed.includes(hours)) return res.status(400).json({ok:false,error:"Ungültige Anmeldedauer"});
    if(!validTeamPassword(team,password)) return res.status(403).json({ok:false,error:"Team-Passwort stimmt nicht"});
    const token=crypto.randomBytes(32).toString("base64url");
    const expiresAt=Date.now()+hours*60*60*1000;
    const sessions=cleanExpiredTeamSessions(readTeamSessions());
    sessions[hashTeamSession(token)]={team,expiresAt,createdAt:Date.now()};
    writeTeamSessions(sessions);
    res.json({ok:true,token,team,expiresAt,durationHours:hours});
  }catch(error){ console.error("TEAM SESSION LOGIN ERROR",error); res.status(500).json({ok:false,error:"Anmeldung fehlgeschlagen"}); }
});

app.post("/team-session/check", (req,res)=>{
  try{
    const token=String(req.body?.token||"");
    if(!token) return res.status(400).json({ok:false});
    const sessions=cleanExpiredTeamSessions(readTeamSessions());
    const hash=hashTeamSession(token);
    const session=sessions[hash];
    writeTeamSessions(sessions);
    if(!session) return res.status(401).json({ok:false});
    res.json({ok:true,team:session.team,expiresAt:session.expiresAt});
  }catch(error){ console.error("TEAM SESSION CHECK ERROR",error); res.status(500).json({ok:false}); }
});

app.post("/team-session/logout", (req,res)=>{
  try{
    const token=String(req.body?.token||"");
    if(token){ const sessions=readTeamSessions(); delete sessions[hashTeamSession(token)]; writeTeamSessions(sessions); }
    res.json({ok:true});
  }catch(error){ console.error("TEAM SESSION LOGOUT ERROR",error); res.status(500).json({ok:false}); }
});

// ============================================================
// TEAM ACCESS CHECK
// ============================================================

app.post(
  "/check-team-access",
  (req, res) => {

    const {
      team,
      password
    } = req.body


    if (!team) {

      return res.json({
        ok: false
      })
    }


    const current =
      readData()


    const saved =
      TEAM_PASSWORDS[team] ??
      current.teamPasswords[team]


    if (
      saved !== undefined
    ) {

      if (
        password ===
        saved
      ) {

        return res.json({
          ok: true
        })

      } else {

        return res.json({
          ok: false
        })
      }
    }


    return res.json({
      ok: false
    })
  }
)


// ============================================================
// HEALTH
// ============================================================

app.get(
  "/health",
  (req, res) => {

    res.json({
      ok: true
    })
  }
)


// ============================================================
// STATIC
// ============================================================

app.use(
  express.static(
    STATIC_DIR
  )
)


app.get(
  "/",
  (req, res) => {

    res.sendFile(
      path.join(
        STATIC_DIR,
        "index.html"
      )
    )
  }
)


// ============================================================
// SERVER
// ============================================================

const PORT =
  process.env.PORT ||
  3000

setInterval(sendDueNextGameReminders, 30 * 1000).unref?.()

app.listen(
  PORT,
  () => {

    console.log(
      "Server läuft auf Port " +
      PORT
    )
  }
)

