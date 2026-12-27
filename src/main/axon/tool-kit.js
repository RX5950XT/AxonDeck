'use strict'

/** 定義 Axon 工具時共用的小零件 */

const text = (value, details = {}) => ({ content: [{ type: 'text', text: value }], details })
const params = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const string = (description) => ({ type: 'string', description })

module.exports = { text, params, string }
