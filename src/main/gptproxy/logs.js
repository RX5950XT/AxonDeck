'use strict'

/** ChatGPT 反代的流量日誌：跟 AGY 同一套表與統計，存在 `<userData>/gpt-proxy-logs.db` */
module.exports = require('../agy/logs').createLogStore('gpt-proxy-logs.db')
