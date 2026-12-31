'use strict'

const test = require('node:test')
const path = require('node:path')
const { mkdtemp, readFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const Fastify = require('fastify')
const multipart = require('..')

test('saveRequestFiles saves the uploaded file when attachFieldsToBody is keyValues', async function (t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'multipart-key-values-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const fastify = Fastify()
  t.after(() => fastify.close())

  await fastify.register(multipart, { attachFieldsToBody: 'keyValues' })

  fastify.post('/', async function (req) {
    const { files, values } = await req.saveRequestFiles({ tmpdir: dir })

    return {
      bodyUploadIsBuffer: Buffer.isBuffer(req.body.upload),
      bodyName: req.body.name,
      valuesKeys: Object.keys(values),
      valuesName: values.name,
      count: files.length,
      fieldname: files[0].fieldname,
      filename: files[0].filename,
      mimetype: files[0].mimetype,
      content: await readFile(files[0].filepath, 'utf8')
    }
  })

  const payload = '--test\r\n' +
    'Content-Disposition: form-data; name="name"\r\n' +
    '\r\n' +
    'hello\r\n' +
    '--test\r\n' +
    'Content-Disposition: form-data; name="upload"; filename="hello.txt"\r\n' +
    'Content-Type: text/plain\r\n' +
    '\r\n' +
    'file-content\r\n' +
    '--test--\r\n'

  const res = await fastify.inject({
    method: 'POST',
    url: '/',
    headers: { 'content-type': 'multipart/form-data; boundary=test' },
    payload
  })

  t.assert.strictEqual(res.statusCode, 200)
  const body = res.json()

  t.assert.strictEqual(body.bodyUploadIsBuffer, true)
  t.assert.strictEqual(body.bodyName, 'hello')
  t.assert.deepStrictEqual(body.valuesKeys, ['name', 'upload'])
  t.assert.strictEqual(body.valuesName, 'hello')
  t.assert.strictEqual(body.count, 1)
  t.assert.strictEqual(body.fieldname, 'upload')
  t.assert.strictEqual(body.filename, 'hello.txt')
  t.assert.strictEqual(body.mimetype, 'text/plain')
  t.assert.strictEqual(body.content, 'file-content')
})

test('saveRequestFiles reports the missing buffer when onFile consumed the stream', async function (t) {
  const fastify = Fastify()
  t.after(() => fastify.close())

  await fastify.register(multipart, {
    attachFieldsToBody: 'keyValues',
    onFile: async function (part) {
      // Drain the stream without buffering it, which is what onFile users do.
      for await (const chunk of part.file) { // eslint-disable-line no-unused-vars
        // nothing to do with the chunk
      }
    }
  })

  fastify.post('/', async function (req) {
    try {
      await req.saveRequestFiles()
      return { threw: false }
    } catch (err) {
      return { threw: true, code: err.code }
    }
  })

  const payload = '--test\r\n' +
    'Content-Disposition: form-data; name="upload"; filename="hello.txt"\r\n' +
    'Content-Type: text/plain\r\n' +
    '\r\n' +
    'file-content\r\n' +
    '--test--\r\n'

  const res = await fastify.inject({
    method: 'POST',
    url: '/',
    headers: { 'content-type': 'multipart/form-data; boundary=test' },
    payload
  })

  t.assert.strictEqual(res.statusCode, 200)
  // Same outcome as attachFieldsToBody: true, where the buffer is equally absent.
  t.assert.deepStrictEqual(res.json(), { threw: true, code: 'FST_FILE_BUFFER_NOT_FOUND' })
})
