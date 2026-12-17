'use strict'

const { test } = require('node:test')
const Fastify = require('fastify')
const multipart = require('..')

const boundary = 'malformedboundary'
const truncatedBody =
  `--${boundary}\r\n` +
  'Content-Disposition: form-data; name="file"; filename="a.bin"\r\n' +
  'Content-Type: application/octet-stream\r\n\r\n' +
  'partial-file-bytes'

test('malformed multipart data is a MalformedMultipartError carrying the parser error as its cause', async function (t) {
  const fastify = Fastify()
  t.after(() => fastify.close())

  await fastify.register(multipart, { attachFieldsToBody: 'keyValues' })

  let seen
  fastify.setErrorHandler((error, _request, reply) => {
    seen = error
    reply.send(error)
  })
  fastify.post('/', async () => ({ ok: true }))

  const response = await fastify.inject({
    method: 'POST',
    url: '/',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: truncatedBody
  })

  t.assert.deepStrictEqual(
    {
      statusCode: response.statusCode,
      isMalformedMultipartError: seen instanceof fastify.multipartErrors.MalformedMultipartError,
      code: seen.code,
      cause: seen.cause.message
    },
    {
      statusCode: 400,
      isMalformedMultipartError: true,
      code: 'FST_MP_MALFORMED',
      cause: 'Unexpected end of multipart data'
    }
  )
})
