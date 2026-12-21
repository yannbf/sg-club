import type { IncomingMessage, ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { createMessage, respondJson } from '../_lib/discord-rest.js'

const channel = '1385351907765129279' // #chat-and-stuff
type Leader = { nickname: string; pings: number }

function validLeader(row: Leader) {
  return typeof row?.nickname === 'string' && row.nickname.length <= 40 &&
    Number.isSafeInteger(row.pings) && row.pings > 0
}

export default async function handler(req: IncomingMessage & { body?: unknown }, res: ServerResponse) {
  if (req.method !== 'POST') return respondJson(res, 405, {})
  const key = process.env.SHURRA_REPORT_SECRET
  const expected = Buffer.from('Bearer ' + key)
  const actual = Buffer.from(req.headers.authorization ?? '')
  if (!key || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return respondJson(res, 401, {})
  }

  const { total, leaders, check } = (req.body ?? {}) as {
    total: number; leaders: Leader[]; check?: boolean
  }
  if (check === true) return respondJson(res, process.env.DISCORD_BOT_TOKEN ? 200 : 503, { check: true })
  if (!Number.isSafeInteger(total) || total < 100 || !Array.isArray(leaders) ||
      !leaders.length || leaders.length > 5 || !leaders.every(validLeader)) {
    return respondJson(res, 400, {})
  }

  const format = (n: number) => n.toLocaleString('en-US')
  const ranking = leaders.map(({ nickname, pings }, index) => {
    const name = nickname.replace(/[\p{Cc}\p{Cf}`]/gu, ' ').trim() || 'Anonymous'
    return `${index + 1}. \`${name}\` — **${format(pings)}**`
  })
  try {
    await createMessage(channel, {
      content: [
        `🔔 Shurra has been pinged **${format(total)} times** in **TGC Crisis**!`,
        '', '🏆 **Top 5 pingers**', ...ranking,
      ].join('\n'),
      allowed_mentions: { parse: [] },
      nonce: 'shurra-' + Math.floor(total / 100),
      enforce_nonce: true,
    }, AbortSignal.timeout(6000))
    return respondJson(res, 200, { sent: true })
  } catch {
    return respondJson(res, 502, {})
  }
}
