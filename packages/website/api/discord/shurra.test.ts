// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import handler from './shurra.js'
import { createMessage } from '../_lib/discord-rest.js'

vi.mock('../_lib/discord-rest.js', () => ({
  createMessage: vi.fn(),
  respondJson: (_res: unknown, code: number) => code,
}))

afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks() })

function run(authorization = 'Bearer test', total = 1234) {
  vi.stubEnv('SHURRA_REPORT_SECRET', 'test')
  return handler({ method: 'POST', headers: { authorization },
    body: { total, leaders: [{ nickname: 'a`@everyone', pings: 42 }] } } as never, {} as never)
}

it('rejects unauthenticated or premature reports', async () => {
  expect(await run('Bearer fake')).toBe(401)
  expect(await run(undefined, 99)).toBe(400)
  expect(createMessage).not.toHaveBeenCalled()
})

it('formats the snapshot without notifying anyone', async () => {
  expect(await run()).toBe(200)
  expect(createMessage).toHaveBeenCalledWith('1385351907765129279', {
    content: expect.stringContaining('**1,234 times**'),
    allowed_mentions: { parse: [] }, nonce: 'shurra-12', enforce_nonce: true,
  }, expect.any(AbortSignal))
  expect(vi.mocked(createMessage).mock.calls[0][1].content).toContain('1. `a @everyone` — **42**')
})

it('reports failed deliveries to the scheduler', async () => {
  vi.mocked(createMessage).mockRejectedValueOnce(new Error())
  expect(await run()).toBe(502)
})
