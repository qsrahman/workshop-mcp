import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBrave } from '../src/brave.js'
import { startFakeBrave } from './helpers.js'

const KEY = 'test-key-do-not-leak-1234'

let fake: Awaited<ReturnType<typeof startFakeBrave>>
let brave: ReturnType<typeof createBrave>

beforeEach(async () => {
  fake = await startFakeBrave()
  brave = createBrave({ apiKey: KEY, baseUrl: fake.baseUrl })
})

afterEach(async () => {
  await fake.close()
})

const webBody = (results: object[], extra: object = {}) => ({
  type: 'search',
  web: { type: 'search', results },
  ...extra,
})

describe('web_search requests', () => {
  it('sends the key in a header, never in the URL, and asks for plain web results', async () => {
    fake.replies.push({ body: webBody([]) })
    await brave.web({ query: 'node streams' })
    const { url, headers } = fake.requests[0]
    expect(url.pathname).toBe('/web/search')
    expect(headers['x-subscription-token']).toBe(KEY)
    expect(headers.accept).toBe('application/json')
    expect(url.toString()).not.toContain(KEY)
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: 'node streams',
      count: '10',
      text_decorations: 'false',
      result_filter: 'web',
    })
  })

  it('passes every option through, normalising the case of codes', async () => {
    fake.replies.push({ body: webBody([]) })
    await brave.web({
      query: 'rust async',
      count: 5,
      offset: 2,
      freshness: 'pw',
      country: 'gb',
      search_lang: 'PT-BR',
      safesearch: 'strict',
    })
    expect(Object.fromEntries(fake.requests[0].url.searchParams)).toEqual({
      q: 'rust async',
      count: '5',
      offset: '2',
      freshness: 'pw',
      country: 'GB',
      search_lang: 'pt-br',
      safesearch: 'strict',
      text_decorations: 'false',
      result_filter: 'web',
    })
  })

  it('encodes a query with special characters', async () => {
    fake.replies.push({ body: webBody([]) })
    await brave.web({ query: 'c++ & "std::vector" #1' })
    expect(fake.requests[0].url.searchParams.get('q')).toBe(
      'c++ & "std::vector" #1',
    )
  })
})

describe('web_search results', () => {
  it('lists title, source, age, URL and description, numbered', async () => {
    fake.replies.push({
      body: webBody([
        {
          title: 'Streams | Node.js',
          url: 'https://nodejs.org/api/stream.html',
          description: 'The stream module.',
          age: '2 weeks ago',
          meta_url: { hostname: 'nodejs.org' },
        },
        { title: 'No extras', url: 'https://example.com/b' },
      ]),
    })
    expect(await brave.web({ query: 'node streams' })).toBe(
      [
        '2 web results for "node streams"',
        '',
        '1. Streams | Node.js (nodejs.org, 2 weeks ago)',
        '   https://nodejs.org/api/stream.html',
        '   The stream module.',
        '',
        '2. No extras',
        '   https://example.com/b',
      ].join('\n'),
    )
  })

  it('redacts the key if Brave echoes it in a result', async () => {
    fake.replies.push({
      body: webBody([
        {
          title: `Result for ${KEY}`,
          url: 'https://example.com',
          description: `token ${KEY}`,
        },
      ]),
    })
    const text = await brave.web({ query: 'x' })
    expect(text).toContain('[redacted]')
    expect(text).not.toContain(KEY)
  })

  it('shows titles and descriptions as text, not with HTML entities', async () => {
    fake.replies.push({
      body: webBody([
        {
          title: 'optional&lt;T &amp;&gt; fails',
          url: 'https://example.com/?a=1&amp;b=2',
          description: 'no member named &#x27;construct&#x27; &quot;here&quot;',
        },
      ]),
    })
    const text = await brave.web({ query: 'x' })
    expect(text).toContain('1. optional<T &> fails')
    expect(text).toContain(`no member named 'construct' "here"`)
    // an address is not HTML: it is passed on as it came
    expect(text).toContain('https://example.com/?a=1&amp;b=2')
  })

  it('redacts a key that is written with entities', async () => {
    const written = [...KEY].map((c) => `&#${c.charCodeAt(0)};`).join('')
    fake.replies.push({
      body: webBody([
        { title: written, url: 'https://x.test', description: written },
      ]),
    })
    const text = await brave.web({ query: 'x' })
    expect(text).toContain('[redacted]')
    expect(text).not.toContain(KEY)
  })

  it('says when the spelling was corrected', async () => {
    fake.replies.push({
      body: webBody([{ title: 'T', url: 'https://x.test' }], {
        query: { altered: 'javascript' },
      }),
    })
    expect(await brave.web({ query: 'javscript' })).toContain(
      '1 web results for "javscript" (spelling corrected to "javascript")',
    )
  })

  it('cuts very long titles and descriptions', async () => {
    fake.replies.push({
      body: webBody([
        {
          title: 'T'.repeat(500),
          url: 'https://x.test',
          description: 'D'.repeat(2000),
        },
      ]),
    })
    const text = await brave.web({ query: 'long' })
    expect(text).toContain('T'.repeat(199) + '…')
    expect(text).toContain('D'.repeat(499) + '…')
    expect(text.length).toBeLessThan(1000)
  })

  it('reports no results as a plain answer, not an error', async () => {
    fake.replies.push({ body: { type: 'search' } })
    expect(await brave.web({ query: 'zzzzqqq' })).toBe(
      'No web results for "zzzzqqq".',
    )
  })
})

describe('failures', () => {
  const failure = async (reply: Parameters<typeof fake.replies.push>[0]) => {
    fake.replies.push(reply)
    return brave.web({ query: 'x' }).then(
      () => 'no error',
      (error: Error) => error.message,
    )
  }

  it('explains a rejected key without repeating it', async () => {
    for (const status of [401, 403]) {
      const message = await failure({
        status,
        body: { error: { detail: 'bad token' } },
      })
      expect(message).toContain(`HTTP ${status}`)
      expect(message).toContain('BRAVE_API_KEY')
      expect(message).not.toContain(KEY)
    }
  })

  it('leaves results alone when the key is too short to tell apart from text', async () => {
    const short = createBrave({ apiKey: 'a', baseUrl: fake.baseUrl })
    fake.replies.push({
      body: webBody([
        { title: 'banana', url: 'https://example.com', description: 'a' },
      ]),
    })
    const text = await short.web({ query: 'x' })
    expect(text).toContain('banana')
    expect(text).not.toContain('[redacted]')
  })

  it('redacts the key if Brave echoes it in an error', async () => {
    const message = await failure({
      status: 401,
      body: { error: { detail: `bad token ${KEY}` } },
    })
    expect(message).toContain('[redacted]')
    expect(message).not.toContain(KEY)
  })

  it('does not retry or claim a reset time when a 429 has no rate-limit headers', async () => {
    fake.replies.push(
      { status: 429, body: { error: { detail: 'slow down' } } },
      { body: webBody([]) },
    )
    const message = await brave.web({ query: 'x' }).then(
      () => 'no error',
      (error: Error) => error.message,
    )
    expect(message).toContain('rate limit reached.')
    expect(message).not.toContain('resets in')
    expect(fake.requests).toHaveLength(1)
  })

  it('recognises an invalid key even though Brave answers it with HTTP 422', async () => {
    // the real response to a made-up key, captured from api.search.brave.com
    const message = await failure({
      status: 422,
      body: {
        type: 'ErrorResponse',
        error: {
          code: 'SUBSCRIPTION_TOKEN_INVALID',
          detail: 'The provided subscription token is invalid.',
          meta: { component: 'authentication' },
          status: 422,
        },
      },
    })
    expect(message).toContain(
      'rejected the API key (HTTP 422: The provided subscription token is invalid.)',
    )
    expect(message).toContain('BRAVE_API_KEY')
    expect(message).not.toContain('search parameters')
    expect(message).not.toContain(KEY)
  })

  it('passes on the detail of a rejected parameter', async () => {
    const message = await failure({
      status: 422,
      body: { error: { detail: 'Unable to validate request parameter(s)' } },
    })
    expect(message).toContain('HTTP 422')
    expect(message).toContain('Unable to validate request parameter(s)')
    expect(message).toContain('check the search parameters')
  })

  it('copes with an error page that is not JSON', async () => {
    const message = await failure({
      status: 502,
      body: '<html>Bad gateway</html>',
    })
    expect(message).toBe('Brave Search returned HTTP 502 Bad Gateway.')
  })

  it('does not echo a malformed JSON body on the success path', async () => {
    const message = await failure({ body: `${KEY}{` })
    expect(message).toBe(
      'Brave Search sent a response that was not valid JSON.',
    )
    expect(message).not.toContain(KEY.slice(0, 10))
  })

  // Only bad JSON is bad JSON: what else can go wrong while the body is read
  // must reach the caller as itself.
  it('says the response was cut off when the connection drops mid-body', async () => {
    expect(await failure({ body: '', partial: 'reset' })).toBe(
      'Brave Search closed the connection before the response was complete.',
    )
  })

  it('says it could not reach Brave, with the system error code', async () => {
    await fake.close() // nothing listens on the port any more
    await expect(brave.web({ query: 'x' })).rejects.toThrow(
      'Could not reach Brave Search (ECONNREFUSED). Check the network connection and BRAVE_API_KEY.',
    )
  })

  // fetch quotes an invalid header value in its error, and that value is the key.
  it('does not repeat a key that cannot be sent as a header', async () => {
    const broken = createBrave({
      apiKey: 'first-half\nsecond-half',
      baseUrl: fake.baseUrl,
    })
    const error = await broken.web({ query: 'x' }).then(
      () => new Error('no error'),
      (thrown: Error) => thrown,
    )
    expect(error.message).toContain('Could not reach Brave Search')
    const everything = `${error.message} ${String(error.cause)}`
    expect(everything).not.toContain('first-half')
    expect(everything).not.toContain('second-half')
  })

  it('lets a cancellation through before any answer', async () => {
    fake.replies.push({ body: {}, delayMs: 2000 })
    const cancel = new AbortController()
    setTimeout(() => cancel.abort(), 50)
    await expect(
      brave.web({ query: 'x' }, cancel.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  // The limit is 15 s; the test shortens it rather than waiting that long.
  it.each([
    ['before any answer', { body: {}, delayMs: 2000 }],
    ['while the body is read', { body: '', partial: 'stall' as const }],
  ])('says Brave did not answer in time, %s', async (_when, reply) => {
    const real = AbortSignal.timeout.bind(AbortSignal)
    const spy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => real(100))
    try {
      expect(await failure(reply)).toBe(
        'Brave Search did not answer within 15 seconds.',
      )
    } finally {
      spy.mockRestore()
    }
  })

  it('lets a cancellation through while the body is read', async () => {
    fake.replies.push({ body: '', partial: 'stall' })
    const cancel = new AbortController()
    setTimeout(() => cancel.abort(), 50)
    await expect(
      brave.web({ query: 'x' }, cancel.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('rejects a response in an unexpected format', async () => {
    expect(
      await failure({ body: { web: { results: 'not a list' } } }),
    ).toContain('unexpected format')
  })

  it('waits out a short per-second rate limit and retries once', async () => {
    fake.replies.push(
      {
        status: 429,
        headers: {
          'x-ratelimit-remaining': '0, 14000',
          'x-ratelimit-reset': '0, 2400000',
        },
        body: { error: { code: 'RATE_LIMITED' } },
      },
      { body: webBody([{ title: 'After the wait', url: 'https://ok.test' }]) },
    )
    expect(await brave.web({ query: 'x' })).toContain('After the wait')
    expect(fake.requests).toHaveLength(2)
  })

  it('gives up after one retry', async () => {
    const limited = {
      status: 429,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '0' },
      body: {},
    }
    fake.replies.push(limited, limited)
    const message = await brave.web({ query: 'x' }).then(
      () => 'no error',
      (error: Error) => error.message,
    )
    expect(message).toContain('rate limit reached')
    expect(fake.requests).toHaveLength(2)
  })

  it('does not wait for a monthly quota that resets in weeks', async () => {
    const message = await failure({
      status: 429,
      headers: {
        'x-ratelimit-remaining': '5, 0',
        'x-ratelimit-reset': '1, 2400000',
      },
      body: {},
    })
    expect(message).toContain('resets in 2400000 seconds')
    expect(fake.requests).toHaveLength(1)
  })

  it('stops when the caller cancels', async () => {
    fake.replies.push({ delayMs: 2000, body: webBody([]) })
    const controller = new AbortController()
    const pending = brave.web({ query: 'x' }, controller.signal)
    setTimeout(() => controller.abort(), 50)
    const started = Date.now()
    await expect(pending).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(1500)
  })
})
