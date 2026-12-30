'use strict'

const Busboy = require('@fastify/busboy')
const os = require('node:os')
const fp = require('fastify-plugin')
const { createWriteStream } = require('node:fs')
const { unlink } = require('node:fs/promises')
const path = require('node:path')
const { generateId } = require('./lib/generateId')
const { safeExtension } = require('./lib/sanitize')
const createError = require('@fastify/error')
const streamToNull = require('./lib/stream-consumer')
const deepmergeAll = require('@fastify/deepmerge')({ all: true })
const { PassThrough, Readable } = require('node:stream')
const { pipeline: pump } = require('node:stream/promises')
const secureJSON = require('secure-json-parse')

const kMultipart = Symbol('multipart')
const kMultipartHandler = Symbol('multipartHandler')
const kSavedRequestFilesResult = Symbol('savedRequestFilesResult')
const kResponseEnded = Symbol('responseEnded')
// Private brand placed on every file wrapper the plugin itself creates from a
// genuine multipart part, so saveRequestFiles()/filesFromFields() only ever
// treat library-created wrappers as uploaded files, never a look-alike object
// taken from a non-multipart (for example application/json) request body.
const kFileField = Symbol('fileField')
// The field wrappers as parsed, kept when attachFieldsToBody is 'keyValues'
// flattens the body into plain values and buffers.
const kParsedFields = Symbol('parsedFields')

const PartsLimitError = createError('FST_PARTS_LIMIT', 'reach parts limit', 413)
const FilesLimitError = createError('FST_FILES_LIMIT', 'reach files limit', 413)
const FieldsLimitError = createError('FST_FIELDS_LIMIT', 'reach fields limit', 413)
const RequestFileTooLargeError = createError('FST_REQ_FILE_TOO_LARGE', 'request file too large', 413)
const PrototypeViolationError = createError('FST_PROTO_VIOLATION', 'prototype property is not allowed as field name', 400)
const InvalidMultipartContentTypeError = createError('FST_INVALID_MULTIPART_CONTENT_TYPE', 'the request is not multipart', 406)
const InvalidJSONFieldError = createError('FST_INVALID_JSON_FIELD_ERROR', 'a request field is not a valid JSON as declared by its Content-Type', 406)
const FileBufferNotFoundError = createError('FST_FILE_BUFFER_NOT_FOUND', 'the file buffer was not found', 500)
const PrematureCloseError = createError('FST_MP_PREMATURE_CLOSE', 'the request was closed before the multipart data was fully parsed', 400)
const NoFormData = createError('FST_NO_FORM_DATA', 'FormData is not available', 500)

function setMultipart (req, _payload, done) {
  req[kMultipart] = true
  done()
}

function busboy (options) {
  try {
    return new Busboy(options)
  } catch (error) {
    const errorEmitter = new PassThrough()
    process.nextTick(function () {
      errorEmitter.emit('error', error)
    })
    return errorEmitter
  }
}

function fastifyMultipart (fastify, options, done) {
  options.limits = {
    ...options.limits,
    parts: options.limits?.parts ?? 1000,
    fileSize: options.limits?.fileSize ?? fastify.initialConfig.bodyLimit
  }

  const attachFieldsToBody = options.attachFieldsToBody

  if (attachFieldsToBody === true || attachFieldsToBody === 'keyValues') {
    if (typeof options.sharedSchemaId === 'string' && attachFieldsToBody === true) {
      fastify.addSchema({
        $id: options.sharedSchemaId,
        type: 'object',
        properties: {
          fieldname: { type: 'string' },
          encoding: { type: 'string' },
          filename: { type: 'string' },
          mimetype: { type: 'string' }
        }
      })
    }

    fastify.addHook('preValidation', async function (req) {
      if (!req.isMultipart()) {
        return
      }

      for await (const part of req.parts(req.routeOptions.config.multipartOptions)) {
        req.body = part.fields

        if (part.file) {
          if (options.onFile) {
            await options.onFile.call(req, part)
          } else {
            await part.toBuffer()
          }
        }
      }

      if (attachFieldsToBody === 'keyValues') {
        const body = {}

        if (req.body) {
          // Keep the parsed wrappers: this mode flattens files into buffers, so
          // saveRequestFiles() has to read them from here and not from the body.
          req[kParsedFields] = req.body

          const reqBodyKeys = Object.keys(req.body)

          for (let i = 0; i < reqBodyKeys.length; ++i) {
            const key = reqBodyKeys[i]
            const field = req.body[key]

            /* Don't modify the body if a field doesn't have a value or an attached buffer */
            if (field.value !== undefined) {
              body[key] = field.value
            } else if (field._buf) {
              body[key] = field._buf
            } else if (Array.isArray(field)) {
              const items = []

              for (let i = 0; i < field.length; ++i) {
                const item = field[i]

                if (item.value !== undefined) {
                  items.push(item.value)
                } else if (item._buf) {
                  items.push(item._buf)
                }
              }

              if (items.length) {
                body[key] = items
              }
            }
          }
        }

        req.body = body
      }
    })

    // The following is not available on old Node.js versions
    // so we must skip it in the test coverage
    /* istanbul ignore next */
    if (globalThis.FormData && !fastify.hasRequestDecorator('formData')) {
      fastify.decorateRequest('formData', async function () {
        const formData = new FormData()
        for (const key in this.body) {
          const value = this.body[key]
          if (Array.isArray(value)) {
            for (const item of value) {
              await append(key, item)
            }
          } else {
            await append(key, value)
          }
        }

        async function append (key, entry) {
          /* c8 ignore next: Buffer.isBuffer is not covered and causing `npm test` to fail */
          if (entry.type === 'file' || (attachFieldsToBody === 'keyValues' && Buffer.isBuffer(entry))) {
            // TODO use File constructor with fs.openAsBlob()
            // if attachFieldsToBody is not set
            // https://nodejs.org/api/fs.html#fsopenasblobpath-options
            formData.append(key, new Blob([await entry.toBuffer()], {
              type: entry.mimetype
            }), entry.filename)
          } else {
            formData.append(key, entry.value)
          }
        }

        return formData
      })
    }
  }

  /* istanbul ignore next */
  if (!fastify.hasRequestDecorator('formData')) {
    fastify.decorateRequest('formData', async function () {
      /* c8 ignore next: Next line is not covered and causing `npm test` to fail */
      throw new NoFormData()
    })
  }

  const defaultThrowFileSizeLimit = typeof options.throwFileSizeLimit === 'boolean'
    ? options.throwFileSizeLimit
    : true

  fastify.decorate('multipartErrors', {
    PartsLimitError,
    FilesLimitError,
    FieldsLimitError,
    PrototypeViolationError,
    InvalidMultipartContentTypeError,
    RequestFileTooLargeError,
    FileBufferNotFoundError,
    PrematureCloseError,
    InvalidJSONFieldError,
    NoFormData
  })

  fastify.addContentTypeParser('multipart/form-data', setMultipart)
  fastify.decorateRequest(kMultipart, false)
  fastify.decorateRequest(kMultipartHandler, handleMultipart)
  fastify.decorateRequest(kSavedRequestFilesResult, null)
  fastify.decorateRequest(kResponseEnded, false)

  fastify.decorateRequest('parts', getMultipartIterator)

  fastify.decorateRequest('isMultipart', isMultipart)
  fastify.decorateRequest('tmpUploads', null)
  fastify.decorateRequest('savedRequestFiles', null)

  // Stream mode
  fastify.decorateRequest('file', getMultipartFile)
  fastify.decorateRequest('files', getMultipartFiles)

  // Disk mode
  fastify.decorateRequest('saveRequestFiles', saveRequestFiles)
  fastify.decorateRequest('cleanRequestFiles', cleanRequestFiles)

  fastify.addHook('onResponse', async (request) => {
    request[kResponseEnded] = true
    await request.cleanRequestFiles()
  })

  // onResponse fires only when the response emits 'finish'/'error'. If the
  // client disconnects before the reply is written, reply.raw emits 'close'
  // without 'finish' and onResponse never runs. Clean the saved temp files on
  // that premature close, and record that the response ended so files saved
  // afterwards (a buffered body saved after the disconnect) are cleaned by
  // saveRequestFiles too.
  fastify.addHook('onRequest', async (request, reply) => {
    reply.raw.on('close', () => {
      if (reply.raw.writableFinished) {
        // Normal completion: the response finished, so onResponse runs and
        // cleans. Nothing to do here.
        return
      }
      request[kResponseEnded] = true
      request.cleanRequestFiles()
    })
  })

  function isMultipart () {
    return this[kMultipart]
  }

  function handleMultipart (opts = {}) {
    if (!this.isMultipart()) {
      throw new InvalidMultipartContentTypeError()
    }

    this.log.debug('starting multipart parsing')

    let values = []
    let pendingHandler = null

    // only one file / field can be processed at a time
    // "null" will close the consumer side
    const ch = (val) => {
      if (pendingHandler) {
        pendingHandler(val)
        pendingHandler = null
      } else {
        values.push(val)
      }
    }

    const handle = (handler) => {
      if (values.length > 0) {
        const value = values[0]
        values = values.slice(1)
        handler(value)
      } else {
        pendingHandler = handler
      }
    }

    const parts = () => {
      return new Promise((resolve, reject) => {
        handle((val) => {
          if (val instanceof Error) return reject(val)
          resolve(val)
        })
      })
    }

    const body = {}
    let lastError = null
    let currentFile = null
    let sawData = false
    const request = this.raw
    const busboyOptions = deepmergeAll(
      { headers: request.headers },
      options,
      opts
    )

    this.log.trace({ busboyOptions }, 'Providing options to busboy')
    const bb = busboy(busboyOptions)

    request.on('close', onRequestClose)
    request.on('error', cleanup)

    bb
      .on('field', onField)
      .on('file', onFile)
      .on('end', cleanup)
      .on('finish', cleanup)
      .on('close', cleanup)
      .on('error', onBusboyError)

    // A parser limit is raised between parts, so busboy is holding either a
    // part it has just finished or one it has only just opened -- `fieldsLimit`
    // suppresses further fields but keeps emitting files. Either way the
    // consumer still has to read that part before it can observe the limit
    // error, and tearing the pipe down here stops it ever getting there: a
    // finished part would be handed over already closed and never settle, and a
    // part still arriving would never receive the rest of its body. Deliver the
    // error and leave the pipe alone; the normal end-of-request path unpipes.
    function onLimit (err) {
      onError(err)
      process.nextTick(() => cleanup(err, true))
    }

    bb.on('partsLimit', function () {
      onLimit(new PartsLimitError())
    })

    bb.on('filesLimit', function () {
      onLimit(new FilesLimitError())
    })

    bb.on('fieldsLimit', function () {
      onLimit(new FieldsLimitError())
    })

    request.once('data', onFirstData)
    request.pipe(bb)

    function onFirstData () {
      sawData = true
    }

    function onBusboyError (err) {
      // an empty body is treated as an empty form rather than as
      // truncated multipart data
      if (!sawData && err.message === 'Unexpected end of multipart data') {
        cleanup()
      } else {
        cleanup(err)
      }
    }

    function onField (name, fieldValue, fieldnameTruncated, valueTruncated, encoding, contentType) {
      // don't overwrite prototypes
      if (name in Object.prototype) {
        onError(new PrototypeViolationError())
        return
      }

      // If it is a JSON field, parse it
      if (contentType.startsWith('application/json')) {
        // If the value was truncated, it can never be a valid JSON. Don't even try to parse
        if (valueTruncated) {
          onError(new InvalidJSONFieldError())
          return
        }

        try {
          fieldValue = secureJSON.parse(fieldValue)
          contentType = 'application/json'
        } catch {
          onError(new InvalidJSONFieldError())
          return
        }
      }

      const value = {
        type: 'field',
        fieldname: name,
        mimetype: contentType,
        encoding,
        value: fieldValue,
        fieldnameTruncated,
        valueTruncated,
        fields: body
      }

      if (body[name] === undefined) {
        body[name] = value
      } else if (Array.isArray(body[name])) {
        body[name].push(value)
      } else {
        body[name] = [body[name], value]
      }

      ch(value)
    }

    function onFile (name, file, filename, encoding, mimetype) {
      // don't overwrite prototypes
      if (name in Object.prototype) {
        // ensure that stream is consumed, any error is suppressed
        streamToNull(file).catch(() => {})
        onError(new PrototypeViolationError())
        return
      }

      const throwFileSizeLimit = typeof opts.throwFileSizeLimit === 'boolean'
        ? opts.throwFileSizeLimit
        : defaultThrowFileSizeLimit

      const value = {
        type: 'file',
        fieldname: name,
        filename,
        encoding,
        mimetype,
        file,
        fields: body,
        _buf: null,
        async toBuffer () {
          if (this._buf) {
            return this._buf
          }
          const fileChunks = []
          let err
          for await (const chunk of this.file) {
            fileChunks.push(chunk)

            if (throwFileSizeLimit && this.file.truncated) {
              err = new RequestFileTooLargeError()
              err.part = this

              onError(err)
              fileChunks.length = 0
            }
          }
          if (err) {
            // throwing in the async iterator will
            // cause the file.destroy() to be called
            // The stream has already been managed by
            // busboy instead
            throw err
          }
          this._buf = Buffer.concat(fileChunks)
          return this._buf
        }
      }

      // Brand this wrapper as library-created so filesFromFields() only accepts
      // wrappers the plugin built, never a look-alike object taken from a
      // non-multipart body. The brand is a module-private Symbol, so a request
      // body cannot forge it, and it is enumerable so a shallow clone
      // (`{ ...wrapper }`) of a genuine wrapper keeps it. Symbols are ignored by
      // JSON.stringify and Object.keys, so the brand never leaks into responses.
      Object.defineProperty(value, kFileField, { value: true, enumerable: true })

      // Attach error listener immediately to prevent uncaught exceptions
      // This is critical when there's an async operation before req.file() is called,
      // allowing the file stream to emit errors before user code can attach listeners
      // However, we only capture and propagate errors from malformed multipart data
      // (e.g., "Part terminated early"), not errors from normal stream consumption
      file.on('error', function (err) {
        // Only propagate errors that indicate malformed multipart data
        // These are the errors that would cause uncaught exceptions
        if (err.message && err.message.includes('terminated early')) {
          onError(err)
        }
        // Other errors are expected to be handled by the consumer of the stream
      })

      // If the consumer destroys the file stream without reading it to the
      // end, busboy stops parsing and will never emit 'finish', so the
      // iteration has to end here (with the last error, if there is one)
      file.on('close', function () {
        if (!file.readableEnded) {
          cleanup()
        }
      })

      if (throwFileSizeLimit) {
        file.on('limit', function () {
          const err = new RequestFileTooLargeError()
          err.part = value
          onError(err)
        })
      }

      if (body[name] === undefined) {
        body[name] = value
      } else if (Array.isArray(body[name])) {
        body[name].push(value)
      } else {
        body[name] = [body[name], value]
      }
      currentFile = file
      ch(value)
    }

    function onError (err) {
      lastError = err
    }

    function onRequestClose () {
      // 'close' on a completed request says nothing about parts busboy is
      // still holding: they must keep flowing and iteration ends on busboy's
      // own end events. A premature close has to end iteration here though,
      // as busboy will never emit 'finish' for a truncated stream.
      if (!request.readableEnded) {
        cleanup(lastError || new PrematureCloseError())
      }
    }

    function cleanup (err, keepParsing = false) {
      if (!keepParsing) {
        request.unpipe(bb)

        if ((err || request.aborted) && currentFile) {
          // Destroy the file stream with the error so that consumers which
          // attach their stream handlers after the fact (e.g. after an async
          // operation) still observe the failure instead of hanging. A plain
          // destroy() leaves the stream destroyed with no error and no
          // 'end', which never settles a later pipeline()/toBuffer() call.
          currentFile.destroy(err)
          currentFile = null
        }
      }

      ch(err || lastError || null)
    }

    return parts
  }

  async function saveRequestFiles (options) {
    // Checks if this has already been run
    if (this[kSavedRequestFilesResult]) {
      return this[kSavedRequestFilesResult]
    }

    let parts
    let values = {}

    if (attachFieldsToBody === true || attachFieldsToBody === 'keyValues') {
      // Only a genuine multipart request carries library-created file wrappers
      // in its body. A non-multipart body (for example application/json) is
      // never fed to filesFromFields(), so attacker JSON cannot be type-confused
      // into an uploaded file. With 'keyValues' the body holds plain values and
      // buffers, so the wrappers are read from the parsed fields instead.
      const fields = attachFieldsToBody === 'keyValues'
        ? (this[kParsedFields] || this.body)
        : this.body
      parts = (this.isMultipart() && fields) ? filesFromFields.call(this, fields) : []
      values = this.body || {}
    } else {
      parts = this.parts(options)
    }

    this.savedRequestFiles = []
    const tmpdir = options?.tmpdir || os.tmpdir()
    this.tmpUploads = []
    let i = 0
    let target
    try {
      for await (const part of parts) {
        if (attachFieldsToBody !== 'keyValues') {
          values = part.fields
        }

        if (!part.file) {
          continue
        }

        const filepath = path.join(tmpdir, generateId() + safeExtension(part.filename || ('file' + i++)))
        target = createWriteStream(filepath, { flags: 'wx', mode: 0o600 })
        this.tmpUploads.push(filepath)
        await pump(part.file, target)
        target = null
        this.savedRequestFiles.push({ ...part, filepath })
      }
    } catch (err) {
      target?.destroy()
      await this.cleanRequestFiles()
      this.log.error({ err }, 'save request file')
      throw err
    }

    // The response lifecycle may have already ended before these files were
    // saved: the client disconnected while a buffered body was being saved, or
    // the files were saved after the response finished. In either case no
    // onResponse or close cleanup will run for them, so clean now.
    if (this[kResponseEnded]) {
      await this.cleanRequestFiles()
    }

    this[kSavedRequestFilesResult] = {
      files: this.savedRequestFiles,
      values
    }

    return this[kSavedRequestFilesResult]
  }

  function * filesFromFields (container) {
    try {
      const fields = Array.isArray(container) ? container : Object.values(container)
      for (let i = 0; i < fields.length; ++i) {
        const field = fields[i]
        if (Array.isArray(field)) {
          for (const subField of filesFromFields.call(this, field)) {
            yield subField
          }
        }
        // Accept only wrappers the plugin itself branded while parsing a real
        // multipart part, not any object that merely looks like one by carrying
        // truthy `file`/`_buf` properties.
        if (!field || typeof field !== 'object' || field[kFileField] !== true) {
          continue
        }
        if (!field._buf) {
          throw new FileBufferNotFoundError()
        }
        field.file = Readable.from(field._buf)
        yield field
      }
    } catch (err) {
      this.log.error({ err }, 'save request file failed')
      throw err
    }
  }

  async function cleanRequestFiles () {
    if (!this.tmpUploads) {
      return
    }
    for (let i = 0; i < this.tmpUploads.length; ++i) {
      const filepath = this.tmpUploads[i]
      try {
        await unlink(filepath)
      } /* c8 ignore start */ catch (error) {
        this.log.error(error, 'Could not delete file')
      }
      /* c8 ignore stop */
    }
  }

  async function getMultipartFile (options) {
    const parts = this[kMultipartHandler](options)
    let part
    while ((part = await parts()) != null) {
      /* Only return a part if the file property exists */
      if (part.file) {
        return part
      }
    }
  }

  async function * getMultipartFiles (options) {
    const parts = this[kMultipartHandler](options)

    let part
    while ((part = await parts()) != null) {
      if (part.file) {
        yield part
      }
    }
  }

  async function * getMultipartIterator (options) {
    const parts = this[kMultipartHandler](options)

    let part
    while ((part = await parts()) != null) {
      yield part
    }
  }

  done()
}

/**
 * Adds a new type `isFile` to help @fastify/swagger generate the correct schema.
 */
function ajvFilePlugin (ajv) {
  return ajv.addKeyword({
    keyword: 'isFile',
    compile: (_schema, parent) => {
      // Updates the schema to match the file type
      parent.type = 'string'
      parent.format = 'binary'
      delete parent.isFile

      return (field /* MultipartFile */) => !!field.file
    },
    error: {
      message: 'should be a file'
    }
  })
}

/**
 * These export configurations enable JS and TS developers
 * to consumer fastify in whatever way best suits their needs.
 */
module.exports = fp(fastifyMultipart, {
  fastify: '5.x',
  name: '@fastify/multipart'
})
module.exports.default = fastifyMultipart
module.exports.fastifyMultipart = fastifyMultipart
module.exports.ajvFilePlugin = ajvFilePlugin
