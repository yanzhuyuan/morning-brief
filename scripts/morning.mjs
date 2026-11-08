#!/usr/bin/env node
// morning.mjs —— 每天早上的「课表 + 计划 + 待办 + 鼓励」拼装并推送到 QQ
//
// 设计原则：
//   1. 只查表，不调用任何模型。数据都在 data/ 和 plans/ 里，脚本只负责拼装。
//   2. 任何一段缺数据都不崩——缺课表就说没课，缺计划就提示去排，缺待办就跳过。
//   3. 不写死任何凭证，全部从环境变量读（GitHub Secrets 注入）。
//
// 用法：
//   node scripts/morning.mjs            # 真发
//   node scripts/morning.mjs --dry-run  # 只打印，不发

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TZ = 'Asia/Shanghai'
const DRY_RUN = process.argv.includes('--dry-run')

// ────────────────────────────── 基础工具 ──────────────────────────────

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'))
}

/** --date=YYYY-MM-DD 用来假装某一天（只影响干跑，便于验收） */
const DATE_OVERRIDE = (() => {
  const a = process.argv.find((x) => x.startsWith('--date='))
  return a ? a.slice('--date='.length) : null
})()

/** 今天的日期信息，全部按北京时间算 */
function todayInfo() {
  const now = new Date()
  const ymd = DATE_OVERRIDE && /^\d{4}-\d{2}-\d{2}$/.test(DATE_OVERRIDE)
    ? DATE_OVERRIDE
    : new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(now) // 2026-11-11
  const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: TZ, weekday: 'long' })
    .format(new Date(`${ymd}T12:00:00+08:00`))
  const [y, m, d] = ymd.split('-')
  return { ymd, weekday, mm: m, dd: d, md: `${m}-${d}`, y }
}

/** 两个 YYYY-MM-DD 相差几天（b 在 a 之前为负） */
function dayDiff(a, b) {
  const A = Date.parse(a + 'T00:00:00Z')
  const B = Date.parse(b + 'T00:00:00Z')
  if (Number.isNaN(A) || Number.isNaN(B)) return null
  return Math.round((A - B) / 86400000)
}

/** 字符串 → 稳定正整数（同一天永远同一个数，用来挑鼓励语） */
function stableHash(s) {
  let h = 0
  for (let i = 0; i < s.length; i += 1) {
    h = (h * 31 + s.charCodeAt(i)) | 0
  }
  return Math.abs(h)
}

/** 按 Unicode 码点切分，不产生孤立代理项 */
function splitByCodepoints(text, size) {
  const chars = Array.from(text)
  const out = []
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''))
  return out.length > 0 ? out : ['']
}

// ────────────────────────── 课表 / 计划 / 待办 ──────────────────────────

/** 教室名缩写，让手机上一眼看清 */
function shortRoom(r = '') {
  let s = String(r)
    .replace(/^1号教学楼/, '1号楼')
    .replace(/^公共教学楼2-/, '公共2-')
  if (s.startsWith('崇德楼')) {
    const m = s.match(/[（(]([^)）]+)[)）]\s*$/)
    s = '崇德楼' + (m ? m[1] : '')
  }
  return s
}

/** 超长课程名缩写 */
const COURSE_ALIAS = {
  毛泽东思想和中国特色社会主义理论体系概论: '毛概'
}
function shortCourse(c = '') {
  return COURSE_ALIAS[c] ?? c
}

/** 取某节次的开始时间 */
function periodStart(p, config) {
  const first = String(p ?? '').split('-')[0].trim()
  return config?.periods?.[first]?.start ?? ''
}

/** 从 schedule.json 里取今天的课 */
function classesOf(ymd) {
  const sch = readJson('data/schedule.json')
  for (const w of sch.weeks ?? []) {
    for (const d of w.days ?? []) {
      if (d.date === ymd) return { week: w.week, classes: d.classes ?? [] }
    }
  }
  return { week: null, classes: [] }
}

/**
 * 解析 plans/ 下所有周计划文件，返回 { startDate, sections }
 * sections: Map<'MM-DD', string[]>
 */
function parsePlanFile(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
  const sections = new Map()
  let cur = null
  for (const raw of lines) {
    const line = raw.trim()
    const h = line.match(/^##\s*(.*)$/)
    if (h) {
      const m = h[1].match(/(\d{1,2})\s*[.\-月/\s]\s*(\d{1,2})/)
      cur = m ? `${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}` : null
      if (cur && !sections.has(cur)) sections.set(cur, [])
      continue
    }
    if (line.startsWith('#')) { cur = null; continue }
    if (cur === null) continue
    const task = line.replace(/^[-*+]\s*/, '').trim()
    if (task !== '') sections.get(cur).push(task)
  }
  const name = path.basename(file)
  const dm = name.match(/(\d{4})-(\d{2})-(\d{2})/)
  const startDate = dm ? `${dm[1]}-${dm[2]}-${dm[3]}` : '0000-00-00'
  return { startDate, sections }
}

/** 找今天的计划行：优先起始日最晚的那个文件 */
function planOf(md) {
  const dir = path.join(ROOT, 'plans')
  if (!fs.existsSync(dir)) return null
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.md') && !f.startsWith('_'))
    .map((f) => path.join(dir, f))
    .map((f) => ({ file: f, ...parsePlanFile(f) }))
    .filter((p) => p.sections.has(md))
    .sort((a, b) => b.startDate.localeCompare(a.startDate))
  if (files.length === 0) return null
  const tasks = files[0].sections.get(md)
  return { file: path.basename(files[0].file), tasks: sortTasks(tasks) }
}

/** 有时间前缀的按时间排序，没时间的保持原顺序排在后面 */
function sortTasks(tasks) {
  const timed = []
  const untimed = []
  for (const t of tasks) {
    const m = t.match(/^(\d{1,2})[:：](\d{2})/)
    if (m) timed.push({ t, key: Number(m[1]) * 60 + Number(m[2]) })
    else untimed.push(t)
  }
  timed.sort((a, b) => a.key - b.key)
  return [...timed.map((x) => x.t), ...untimed]
}

// ────────────────────── 待办的日期识别 ──────────────────────

const WEEKDAY_MAP = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 }

/**
 * 从待办标题里猜出「哪天要交」——只认两种写法：
 *   ① 显式日期：11-13 / 11.13 / 11月13日 / 2026-11-13
 *   ② 周几    ：周五 / 星期五（取今天之后最近的那个，含今天）
 * 都认不出就返回 null，表示这是「长期待办」，每天都提。
 */
function resolveDueDate(title, todayYmd) {
  const year = todayYmd.slice(0, 4)

  const md = title.match(/(?:(20\d{2})[-./])?(\d{1,2})[-./月](\d{1,2})日?/)
  if (md) {
    const y = md[1] ?? year
    const cand = `${y}-${String(md[2]).padStart(2, '0')}-${String(md[3]).padStart(2, '0')}`
    if (!Number.isNaN(Date.parse(cand + 'T00:00:00Z'))) {
      // 没写年份且已经过去很久的，当成明年
      if (!md[1] && dayDiff(cand, todayYmd) < -30) return `${Number(year) + 1}${cand.slice(4)}`
      return cand
    }
  }

  const wd = title.match(/(?:周|星期)\s*([一二三四五六日天])/)
  if (wd) {
    const target = WEEKDAY_MAP[wd[1]]
    if (target !== undefined) {
      const base = new Date(todayYmd + 'T00:00:00Z')
      let delta = (target - base.getUTCDay() + 7) % 7
      // 刚过去一两天就别滚到下周去了，按「已过期」更贴近真实意图
      if (delta >= 6) {
        const prev = delta - 7
        if (prev >= -2) delta = prev
      }
      base.setUTCDate(base.getUTCDate() + delta)
      return base.toISOString().slice(0, 10)
    }
  }

  return null
}

/** 给待办加「还有几天」标签，太远的先不显示 */
function annotateTodos(todos, todayYmd) {
  if (!Array.isArray(todos)) return []
  const out = []
  for (const title of todos) {
    const due = resolveDueDate(title, todayYmd)
    if (due === null) {
      out.push(title) // 没有日期：长期待办，天天提
      continue
    }
    const diff = dayDiff(due, todayYmd)
    if (diff === null) { out.push(title); continue }
    if (diff > 7) continue // 还早，先不打扰
    const tag = diff === 0 ? '（今天）' : diff > 0 ? `（${diff}天后）` : `（已过期 ${-diff} 天）`
    out.push(`${title}${tag}`)
  }
  return out
}

/** 拉 GitHub 未关闭的 Issue 当待办 */
async function fetchTodos() {
  // 调试用：--todos="周五交实验|11-20 交材料|天天背单词"（竖线分隔）
  const mock = process.argv.find((x) => x.startsWith('--todos='))
  if (mock) return mock.slice('--todos='.length).split('|').map((s) => s.trim()).filter(Boolean)

  const token = process.env.GITHUB_TOKEN
  const repo = process.env.REPO
  if (!token || !repo) return null
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/issues?state=open&per_page=50`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'morning-brief'
      }
    })
    if (!res.ok) return null
    const arr = await res.json()
    return arr.filter((i) => !i.pull_request).map((i) => String(i.title ?? '').trim()).filter(Boolean)
  } catch {
    return null
  }
}

// ────────────────────────────── 拼消息 ──────────────────────────────

function compose() {
  const config = readJson('data/config.json')
  const { ymd, weekday, mm, dd, md } = todayInfo()
  const { week: schWeek, classes } = classesOf(ymd)

  // 周次用日期算（没课的日子也算得出第几周），算不出来才退回课表里的周次
  const week = (() => {
    const s = config.semester
    if (!s?.week11Start) return schWeek
    const diff = dayDiff(ymd, s.week11Start)
    if (diff === null) return schWeek
    return (s.week11Number ?? 11) + Math.floor(diff / 7)
  })()

  const cov = readJson('data/schedule.json')._meta?.coverage ?? null

  const L = []
  L.push(`☀️ 早上好，${config.name ?? ''}`.trim())
  L.push(`${week ? `第${week}周 · ` : ''}${weekday} ${mm}-${dd}`)

  // 课程
  L.push('')
  if (cov && ymd < cov.from) {
    L.push(`📚 今天没课（课表数据从 ${cov.from} 开始）`)
  } else if (cov && ymd > cov.to) {
    L.push(`📚 今天没课（课表只到 ${cov.to}，要补截图）`)
  } else if (classes.length === 0) {
    L.push('📚 今天没课')
  } else {
    L.push('📚 今日课程')
    for (const c of classes) {
      const t = periodStart(c.p, config)
      const room = shortRoom(c.r)
      L.push(`· ${c.p}节${t ? ` ${t}` : ''} ${shortCourse(c.c)}${room ? ` @${room}` : '（教室待确认）'}`)
    }
  }

  // 计划
  L.push('')
  const plan = planOf(md)
  if (plan) {
    L.push('🎯 今日计划')
    for (const t of plan.tasks) L.push(`· ${t}`)
  } else {
    L.push('🎯 今日计划')
    L.push('⚠️ 本周计划还没排（plans/ 里没找到今天）')
  }

  // 计划里已经排了六级就不重复列（排程表通常已经把六级塞进具体时段）
  const planHasCet6 = Boolean(plan && plan.tasks.some((t) => t.includes('六级')))

  // 六级
  const examDate = config.cet6?.examDate
  const left = examDate ? dayDiff(examDate, ymd) : null
  if (examDate === ymd) {
    L.push('')
    L.push('🎓 今天就是六级考试，考完再想别的')
  } else if (!planHasCet6) {
    let cet = null
    try { cet = readJson('data/cet6.json')[ymd] ?? null } catch { cet = null }
    if (cet && left !== null && left >= 0) {
      L.push('')
      L.push(`📝 六级（距考试 ${left} 天）`)
      for (const k of ['words', 'listening', 'reading', 'writing']) {
        const v = String(cet[k] ?? '').trim()
        if (v && v !== '—') L.push(`· ${v}`)
      }
    }
  }

  // 待办在 main 里 await（fetchTodos 是异步的）
  return { L }
}

// ────────────────────────────── 发送 ──────────────────────────────

async function getQQToken(appId, appSecret) {
  const res = await fetch('https://bots.qq.com/app/getAppAccessToken', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret: appSecret })
  })
  const j = await res.json().catch(() => null)
  const token = j?.access_token
  if (typeof token !== 'string' || token === '') {
    throw new Error('换 access_token 失败：' + JSON.stringify(j))
  }
  return token
}

async function sendQQ(token, openid, content) {
  const chunks = splitByCodepoints(content, 2000)
  // msg_seq 是平台去重键：每条递增，避免被当成重复消息吞掉
  let seq = Math.floor(Date.now() / 1000) % 900000
  for (const c of chunks) {
    seq += 1
    const res = await fetch(`https://api.sgroup.qq.com/v2/users/${openid}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `QQBot ${token}` },
      body: JSON.stringify({ content: c, msg_type: 0, msg_seq: seq })
    })
    const j = await res.json().catch(() => null)
    if (!res.ok || (j && typeof j.code === 'string' && j.code !== '')) {
      throw new Error(`QQ 发送失败 HTTP ${res.status}: ${JSON.stringify(j)}`)
    }
  }
  return chunks.length
}

// ────────────────────────────── 主流程 ──────────────────────────────

async function main() {
  const { L } = compose()
  const todos = await fetchTodos()

  const todoList = annotateTodos(todos, todayInfo().ymd)
  if (todoList.length > 0) {
    L.push('')
    L.push(`✅ 待办（${todoList.length}）`)
    for (const t of todoList) L.push(`· ${t}`)
  }

  // 鼓励语：同一天永远同一条
  try {
    const quotes = readJson('data/quotes.json').quotes ?? []
    if (quotes.length > 0) {
      const { ymd } = todayInfo()
      L.push('')
      L.push(`💛 ${quotes[stableHash(ymd) % quotes.length]}`)
    }
  } catch { /* 没鼓励语也能发 */ }

  const content = L.join('\n')

  if (DRY_RUN) {
    console.log('===== DRY RUN =====')
    console.log(content)
    console.log('===== 共 ' + Array.from(content).length + ' 字 =====')
    return
  }

  const appId = process.env.QQ_APP_ID
  const appSecret = process.env.QQ_APP_SECRET
  const openid = process.env.QQ_OPENID
  const missing = []
  if (!appId) missing.push('QQ_APP_ID')
  if (!appSecret) missing.push('QQ_APP_SECRET')
  if (!openid) missing.push('QQ_OPENID')
  if (missing.length > 0) {
    console.error('缺少环境变量：' + missing.join('、'))
    process.exit(1)
  }

  const token = await getQQToken(appId, appSecret)
  const n = await sendQQ(token, openid, content)
  console.log(`已发送 ${n} 条消息`)
}

main().catch((err) => {
  console.error('执行失败：' + (err?.stack ?? err))
  process.exit(1)
})
