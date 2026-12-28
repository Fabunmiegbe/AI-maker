// Duskreel server: the only place secret keys live. Deploys to Vercel as is.
import express from 'express'
import cors from 'cors'
import { rateLimit } from 'express-rate-limit'
import { createHash } from 'node:crypto'
import { initializeApp, cert } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { getFirestore } from 'firebase-admin/firestore'

const env = process.env
// The one account allowed to use this server. OWNER_UID on Vercel overrides it.
const owner = (env.OWNER_UID || 'L5cXrjTrwFbtkj3XiwbtjmVMArn1').trim()
const models = {
  text: env.FAL_TEXT_MODEL || 'lightricks/ltx-2.5/text-to-video/fast',
  image: env.FAL_IMAGE_MODEL || 'lightricks/ltx-2.5/image-to-video/fast',
  picture: env.FAL_PICTURE_MODEL || 'fal-ai/flux/schnell',
}
let db = null, auth = null
try {
  const app = initializeApp({ credential: cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)) })
  db = getFirestore(app); auth = getAuth(app)
} catch { console.error('FIREBASE_SERVICE_ACCOUNT is missing or is not valid JSON.') }

class Fail extends Error { constructor(status, message) { super(message); this.status = status } }
const need = (...names) => { const missing = names.filter(n => !env[n]); if (missing.length) throw new Fail(503, `Set ${missing.join(', ')} on your server, then redeploy.`) }
const text = (v, max, min = 1) => { if (typeof v !== 'string' || v.trim().length < min || v.length > max) throw new Fail(400, 'Some of the text sent is missing or too long.'); return v.trim() }
const oneOf = (v, list) => { if (!list.includes(v)) throw new Fail(400, 'Unsupported option.'); return v }

async function call(url, { headers, body, method = body ? 'POST' : 'GET', name, raw }) {
  const res = await fetch(url, { method, headers: { ...headers, ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(60000) })
  if (!res.ok) {
    console.error(name, res.status, (await res.text()).slice(0, 500))
    const e = new Fail(502, res.status === 401 || res.status === 403 ? `${name} rejected the key or the account has no credit.` : `${name} answered with error ${res.status}.`)
    e.upstream = res.status
    throw e
  }
  return raw ? res : res.json()
}
const fal = (url, body, method) => call(url, { headers: { Authorization: `Key ${env.FAL_KEY}` }, body, method, name: 'fal.ai' })

// Cloudinary signed requests
const sign = params => createHash('sha1').update(Object.keys(params).sort().map(k => `${k}=${params[k]}`).join('&') + env.CLOUDINARY_API_SECRET).digest('hex')
function signed(extra = {}) {
  need('CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET')
  const params = { folder: 'duskreel', timestamp: Math.floor(Date.now() / 1000), ...extra }
  return { ...params, api_key: env.CLOUDINARY_API_KEY, signature: sign(params) }
}
/** Copy a provider file (URL or data URL) into your Cloudinary so it does not expire. */
async function keep(file, id) {
  const form = new FormData()
  for (const [k, v] of Object.entries({ file, ...signed(id && { public_id: id }) })) form.append(k, String(v))
  const res = await fetch(`https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/auto/upload`, { method: 'POST', body: form, signal: AbortSignal.timeout(90000) })
  if (!res.ok) { console.error('Cloudinary', res.status); throw new Fail(502, 'Could not save the file to Cloudinary.') }
  return (await res.json()).secure_url
}

async function ai(system, user) {
  need('OPENAI_API_KEY')
  const r = await call('https://api.openai.com/v1/chat/completions', { name: 'OpenAI', headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    body: { model: env.OPENAI_MODEL || 'gpt-6-luna', response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] } })
  try { return JSON.parse(r.choices[0].message.content) } catch { throw new Fail(502, 'OpenAI sent an unreadable answer. Try again.') }
}

const app = express()
app.set('trust proxy', 1)
app.use(cors({ origin: (env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean) }))
app.use(express.json({ limit: '100kb' }))
app.use(rateLimit({ windowMs: 60_000, limit: 120 }))

app.get(['/', '/api/health'], (req, res) => res.json({ ok: true, providers: {
  fal: Boolean(env.FAL_KEY), openai: Boolean(env.OPENAI_API_KEY), elevenlabs: Boolean(env.ELEVENLABS_API_KEY),
  cloudinary: Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET),
} }))

// Everything below is for the owner only.
app.use('/api', async (req, res, next) => {
  if (!auth) throw new Fail(503, 'Set FIREBASE_SERVICE_ACCOUNT on your server.')
  const token = req.headers.authorization?.replace(/^Bearer /, '')
  const user = token && await auth.verifyIdToken(token).catch(() => null)
  if (user?.uid !== owner) throw new Fail(401, 'This account is not allowed. Sign in with the owner account.')
  next()
})

app.post('/api/sign', (req, res) => res.json({ ...signed(), cloudName: env.CLOUDINARY_CLOUD_NAME }))

/** Count paid requests per day so a bug or a stolen session cannot run up a large bill. */
async function spend() {
  const ref = db.collection('usage').doc(new Date().toISOString().slice(0, 10))
  const limit = Number(env.MAX_DAILY_GENERATIONS) || 20
  await db.runTransaction(async t => {
    const count = (await t.get(ref)).data()?.count || 0
    if (count >= limit) throw new Fail(429, `Daily limit of ${limit} paid video and picture requests reached. Raise MAX_DAILY_GENERATIONS if you mean to.`)
    t.set(ref, { count: count + 1 })
  })
}

app.post('/api/generations', async (req, res) => {
  const b = req.body || {}
  if (!/^[\w-]{8,64}$/.test(b.requestKey)) throw new Fail(400, 'Bad request key.')
  const input = { prompt: text(b.prompt, 1500, 8), duration: oneOf(b.duration, [6, 8, 10, 12, 14, 16, 18, 20]), resolution: oneOf(b.resolution, ['720p', '1080p']), aspect_ratio: oneOf(b.aspectRatio, ['16:9', '9:16']) }
  if (b.imageUrl) {
    if (!String(b.imageUrl).startsWith(`https://res.cloudinary.com/${env.CLOUDINARY_CLOUD_NAME}/`)) throw new Fail(400, 'The picture must be one you uploaded to this studio.')
    input.image_url = b.imageUrl
  }
  need('FAL_KEY', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET')
  const ref = db.collection('generations').doc(b.requestKey)
  const old = (await ref.get()).data()
  if (old && !(old.status === 'failed' && !old.status_url)) return res.json({ id: ref.id })
  if (old) await ref.delete()
  // create() fails if the key exists, so two identical clicks cannot both pay.
  try { await ref.create({ status: 'submitting', created: Date.now() }) } catch { return res.json({ id: ref.id }) }
  try {
    await spend()
    const job = await fal(`https://queue.fal.run/${input.image_url ? models.image : models.text}`, input)
    await ref.update({ status: 'queued', status_url: job.status_url, response_url: job.response_url, cancel_url: job.cancel_url || null })
  } catch (e) {
    await ref.update({ status: 'failed', error: e.message })
    throw e
  }
  res.status(202).json({ id: ref.id })
})

const jobRef = id => { if (!/^[\w-]{8,64}$/.test(id)) throw new Fail(404, 'Not found.'); return db.collection('generations').doc(id) }

app.get('/api/generations/:id', async (req, res) => {
  const ref = jobRef(req.params.id)
  const row = (await ref.get()).data()
  if (!row) throw new Fail(404, 'That job no longer exists.')
  if (row.status === 'completed') return res.json({ state: 'completed', url: row.url })
  if (row.status === 'failed' || row.status === 'cancelled') return res.json({ state: 'failed', error: row.error })
  if (!row.status_url) {
    const stale = Date.now() - row.created > 120000
    return res.json(stale ? { state: 'failed', error: 'The request never reached fal.ai. Check your fal.ai history before trying again.' } : { state: 'queued' })
  }
  const status = await fal(row.status_url)
  if (status.status !== 'COMPLETED') return res.json({ state: status.status === 'IN_PROGRESS' ? 'in_progress' : 'queued' })
  let result
  try { result = await fal(row.response_url) } catch (e) {
    if (!(e.upstream >= 400 && e.upstream < 500)) throw e
    result = {}
  }
  if (!result.video?.url) {
    const error = 'fal.ai could not make this video. Its request history shows the reason.'
    await ref.update({ status: 'failed', error })
    return res.json({ state: 'failed', error })
  }
  const url = await keep(result.video.url, ref.id)
  await ref.update({ status: 'completed', url })
  res.json({ state: 'completed', url })
})

app.delete('/api/generations/:id', async (req, res) => {
  const ref = jobRef(req.params.id)
  const row = (await ref.get()).data()
  if (row && ['queued', 'submitting'].includes(row.status)) {
    if (row.cancel_url) await fal(row.cancel_url, undefined, 'PUT').catch(() => {})
    await ref.update({ status: 'cancelled', error: 'Cancelled.' })
  }
  res.json({ ok: true })
})

app.post('/api/image', async (req, res) => {
  const prompt = text(req.body?.prompt, 1500, 8)
  const image_size = oneOf(req.body?.aspectRatio, ['1:1', '16:9']) === '1:1' ? 'square_hd' : 'landscape_16_9'
  need('FAL_KEY', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET')
  await spend()
  const r = await fal(`https://fal.run/${models.picture}`, { prompt, image_size })
  if (!r.images?.[0]?.url) throw new Fail(502, 'fal.ai returned no picture.')
  res.json({ url: await keep(r.images[0].url) })
})

app.post('/api/enhance', async (req, res) => {
  const prompt = text(req.body?.prompt, 1500)
  const r = await ai('Rewrite the idea as one vivid video generation prompt under 900 characters, keeping its subject. Reply as JSON: {"prompt": string}', `Style: ${text(req.body.style, 40)}. Camera: ${text(req.body.movement, 40)}. Idea: ${prompt}`)
  res.json({ prompt: String(r.prompt || prompt) })
})

app.post('/api/script', async (req, res) => {
  const b = req.body || {}
  const story = text(b.story, 20000, 60)
  const minutes = Math.min(5, Math.max(0.5, Number(b.minutes) || 1))
  const scenes = Math.min(24, Math.max(3, Math.round(minutes * 60 / 7)))
  const r = await ai(`You are a screenwriter. Turn the story into about ${scenes} filmable scenes. Write dialogue in ${text(b.language, 40)} as "Name: line". Write descriptions and character details in English for an image model, and repeat each character's defining looks consistently. Reuse the known characters' names and looks.
Reply as JSON: {"characters":[{"name","age","appearance","clothing","hair"}],"scenes":[{"description","dialogue","characters":[names],"camera": one of "Wide shot","Medium shot","Close-up","Over the shoulder","Low angle","High angle","Aerial","movement": one of "Still","Slow push in","Pull out","Pan left","Pan right","Crane up","Orbit","Handheld","duration": 6, 8 or 10}]}`,
    JSON.stringify({ title: String(b.title).slice(0, 100), genre: String(b.genre).slice(0, 40), style: String(b.style).slice(0, 40), known: (Array.isArray(b.characters) ? b.characters : []).slice(0, 20), story }))
  if (!Array.isArray(r.scenes)) throw new Fail(502, 'OpenAI returned no scenes. Try again.')
  res.json(r)
})

const eleven = () => { need('ELEVENLABS_API_KEY'); return { 'xi-api-key': env.ELEVENLABS_API_KEY } }
app.get('/api/voices', async (req, res) => {
  const r = await call('https://api.elevenlabs.io/v1/voices', { headers: eleven(), name: 'ElevenLabs' })
  res.json({ voices: r.voices.map(v => ({ id: v.voice_id, name: v.name, gender: v.labels?.gender })) })
})
app.post('/api/voice', async (req, res) => {
  const b = req.body || {}
  const line = text(b.text, 2000)
  if (!/^\w{10,40}$/.test(b.voiceId)) throw new Fail(400, 'Choose a voice.')
  const stability = { Neutral: 0.5, Cheerful: 0.35, Calm: 0.75, Dramatic: 0.25, Excited: 0.2, Sad: 0.65 }[b.tone] ?? 0.5
  const audio = await call(`https://api.elevenlabs.io/v1/text-to-speech/${b.voiceId}`, { headers: eleven(), name: 'ElevenLabs', raw: true,
    body: { text: line, model_id: env.ELEVENLABS_MODEL || 'eleven_multilingual_v2', voice_settings: { stability, similarity_boost: 0.75, speed: Math.min(1.2, Math.max(0.7, Number(b.speed) || 1)) } } })
  res.json({ url: await keep(`data:audio/mpeg;base64,${Buffer.from(await audio.arrayBuffer()).toString('base64')}`) })
})

app.use((err, req, res, next) => {
  if (!(err instanceof Fail)) console.error(err)
  res.status(err.status || 500).json({ error: err instanceof Fail ? err.message : 'The server hit an unexpected error. See its logs.' })
})

if (!env.VERCEL) app.listen(env.PORT || 8787)
export default app
