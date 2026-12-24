/**
 * Wiki 结构数据上传简化参考脚本（ES5）：选 JSON → 自动分片 → mw.Api 写入 Data:Structures。
 * 依赖：structureDataMultipart.js（WSRStructureData）、jQuery、mw.Api。
 *
 * 注意：本文件为仓库内精简版，不包含线上 `零件:StructureRenderUpload.js` 的覆盖二次确认面板与
 * 封面取景台功能，请勿直接用本文件覆盖线上零件页。
 */
/* global $, mw, document, window, WSRStructureData */
;(function () {
  var SD = window.WSRStructureData
  if (!SD) {
    console.error('[StructureRenderUpload] 缺少 WSRStructureData')
    return
  }

  function log(el, msg) {
    var line = document.createElement('div')
    line.className = 'wsr-upload-log__line'
    line.textContent = msg
    el.appendChild(line)
    el.scrollTop = el.scrollHeight
  }

  function clearLog(el) {
    el.innerHTML = ''
  }

  function basenameFromFile(file) {
    if (!file || !file.name) {
      return ''
    }
    return SD.normalizeBase(file.name.replace(/\.json$/i, ''))
  }

  function validRevision(id) {
    return typeof id === 'number' && isFinite(id) && Math.floor(id) === id && id > 0
  }

  function validPartCount(n) {
    return typeof n === 'number' && isFinite(n) && n >= 1 && n <= 32 && Math.floor(n) === n
  }

  function isMissingPage(page) {
    return !!(page && 'missing' in page && page.missing !== false)
  }

  function conflictError() {
    var err = new Error('目标页面已变动，请重新检查后再确认上传。')
    err.code = 'editconflict'
    return err
  }

  // 兼容 mw.Api 的失败回调和返回 error 字段的响应。
  function requestError(code, data, fallback) {
    var err = data && data.error
    var reason = (typeof code === 'string' && code) || (err && err.code)
    if (reason === 'editconflict' || reason === 'pagedeleted' || reason === 'articleexists') {
      return conflictError()
    }
    var info = (err && err.info) || (code && code.message) || reason
    return new Error(info ? fallback + '（' + info + '）' : fallback)
  }

  function fetchIndexDoc(api, base, onOk, onErr) {
    var title = SD.indexTitle(base)
    var failed = function (code, data) {
      onErr(requestError(code, data, '无法读取 ' + title))
    }
    api
      .get({
        action: 'query',
        titles: title,
        prop: 'revisions',
        rvprop: 'ids|content',
        rvslots: 'main',
        format: 'json'
      })
      .done(function (data) {
        if (!data || data.error) {
          failed(null, data)
          return
        }
        var pages = data.query && data.query.pages
        if (!pages) {
          failed(null, data)
          return
        }
        var keys = Object.keys(pages)
        var page = keys.length === 1 ? pages[keys[0]] : null
        if (!page || typeof page !== 'object' || 'invalid' in page) {
          failed(null, data)
          return
        }
        if (isMissingPage(page)) {
          onOk(null, null)
          return
        }
        var rev = page.revisions && page.revisions[0]
        if (!rev || !validRevision(rev.revid)) {
          onErr(new Error('无法确认 ' + title + ' 的当前修订，已取消覆盖。'))
          return
        }
        var slot = rev.slots && rev.slots.main
        var content = slot && (slot['*'] || slot.content)
        if (!content) {
          onErr(new Error('无法读取 ' + title + ' 的原始结构，已取消覆盖。'))
          return
        }
        var doc
        try {
          doc = JSON.parse(content)
        } catch (parseErr) {
          onErr(new Error('无法读取 ' + title + ' 的原始结构，已取消覆盖。'))
          return
        }
        if (!doc || typeof doc !== 'object' || Object.prototype.toString.call(doc) === '[object Array]') {
          onErr(new Error('无法读取 ' + title + ' 的原始结构，已取消覆盖。'))
          return
        }
        if (doc.documentFormat === SD.PART) {
          onErr(new Error('此名称对应已有结构的分片，请换一个结构名称。'))
          return
        }
        if (doc.documentFormat === SD.MULTIPART && !validPartCount(doc.partCount)) {
          onErr(new Error('旧分片索引无效，已取消覆盖。'))
          return
        }
        onOk(doc, rev.revid)
      })
      .fail(failed)
  }

  function editPage(api, req, isIndex, onOk, onErr) {
    function failed(code, data) {
      if (!code && data && data.error && !data.error.code && data.error.info) {
        onErr(new Error(data.error.info))
        return
      }
      if (!isIndex) {
        onErr(
          new Error(
            '分片 ' + req.title + ' 写入失败，索引未更新。请检查权限或换一个未使用的名称。'
          )
        )
        return
      }
      onErr(requestError(code, data, '未能确认索引写入结果，请刷新核对后再试'))
    }
    api
      .postWithToken('csrf', req)
      .done(function (data) {
        if (data && !data.error && data.edit && data.edit.result === 'Success') {
          onOk(data.edit)
          return
        }
        failed(null, data)
      })
      .fail(failed)
  }

  function runTasksSequential(tasks, onDone, onErr) {
    var i = 0
    function next() {
      if (i >= tasks.length) {
        onDone()
        return
      }
      var task = tasks[i]
      i += 1
      task(next, onErr)
    }
    next()
  }

  function readFileAsText(file, onOk, onErr) {
    var reader = new FileReader()
    reader.onload = function () {
      onOk(String(reader.result || ''))
    }
    reader.onerror = function () {
      onErr(new Error('无法读取文件'))
    }
    reader.readAsText(file, 'UTF-8')
  }

  function publishPlan(api, plan, revisionId, logEl, onProgress, onDone, onErr) {
    // 固定的旧式分片标题必须只创建（createonly），且不删除旧分片；最后才发布索引。
    // 任一分片或索引冲突失败时，读者继续使用原索引，不会丢失历史分片。
    var pages = plan.pages.slice(1).concat([plan.pages[0]])
    var tasks = []
    var i
    for (i = 0; i < pages.length; i++) {
      ;(function (page, idx, isIndex) {
        tasks.push(function (next, fail) {
          var step = idx + '/' + pages.length
          onProgress('上传 ' + step)
          if (logEl) {
            log(logEl, '[' + step + '] ' + page.title)
          }
          var sum =
            plan.mode === 'single'
              ? 'StructureRender：上传结构数据'
              : 'StructureRender：上传结构数据（' + step + '）'
          var req = {
            action: 'edit',
            title: page.title,
            text: page.text,
            summary: sum,
            format: 'json'
          }
          if (isIndex && revisionId !== null) {
            req.baserevid = revisionId
            req.nocreate = 1
          } else {
            req.createonly = 1
          }
          editPage(api, req, isIndex, function () {
            next()
          }, fail)
        })
      })(pages[i], i + 1, i === pages.length - 1)
    }
    runTasksSequential(tasks, onDone, onErr)
  }

  function runUpload(options, onDone, onErr) {
    var file = options.file
    var base = SD.normalizeBase(options.baseName || basenameFromFile(file))
    var overwrite = options.overwrite !== false
    var logEl = options.logEl
    var onProgress = options.onProgress || function () {}
    var api = options.api || new mw.Api()

    if (logEl) {
      clearLog(logEl)
    }

    if (file.size > SD.MAX_UPLOAD_FILE_BYTES) {
      onErr(
        new Error(
          '文件不能超过 10 MB（当前约 ' +
            Math.ceil(file.size / (1024 * 1024)) +
            ' MB）。请缩小选区后重新导出。'
        )
      )
      return
    }

    if (logEl) {
      log(logEl, '读取文件…')
    }

    readFileAsText(
      file,
      function (text) {
        var doc
        try {
          doc = JSON.parse(text)
        } catch (e) {
          onErr(new Error('JSON 解析失败：' + e.message))
          return
        }
        if (doc && (doc.documentFormat === SD.PART || doc.documentFormat === SD.MULTIPART)) {
          onErr(new Error('请上传完整场景文件，不要单独上传索引或分片。'))
          return
        }
        var plan
        try {
          plan = SD.planUpload(base, doc)
        } catch (planErr) {
          onErr(planErr)
          return
        }
        if (logEl) {
          if (plan.mode === 'single') {
            log(logEl, '将单页上传（' + plan.pages[0].title + '）')
          } else {
            log(logEl, '将分 ' + plan.partCount + ' 片上传')
          }
        }

        fetchIndexDoc(api, base, function (idx, revisionId) {
          if (options.expectedRevision !== undefined && options.expectedRevision !== revisionId) {
            onErr(conflictError())
            return
          }
          if (idx && !overwrite) {
            onErr(
              new Error(
                '已存在 ' +
                  SD.indexTitle(base) +
                  '。勾选「覆盖已有数据」后再上传，或换一个结构名称。'
              )
            )
            return
          }
          if (idx && revisionId === null) {
            onErr(new Error('无法确认原页面修订号，已取消覆盖'))
            return
          }
          if (idx && idx.documentFormat === SD.MULTIPART) {
            if (!validPartCount(idx.partCount)) {
              onErr(new Error('旧分片索引无效，已取消覆盖'))
              return
            }
            if (plan.mode === 'multipart') {
              onErr(new Error('同名分片仍在使用。请换一个新结构名称，或缩小文件后改为单页。'))
              return
            }
          }
          publishPlan(
            api,
            plan,
            revisionId,
            logEl,
            onProgress,
            function () {
              if (logEl) {
                log(logEl, '完成。词条请使用 data-wsr-structure="' + base + '"')
              }
              onDone({ plan: plan, base: base })
            },
            onErr
          )
        }, onErr)
      },
      onErr
    )
  }

  function injectUploadStyles() {
    if (document.getElementById('wsr-upload-style')) {
      return
    }
    var s = document.createElement('style')
    s.id = 'wsr-upload-style'
    s.textContent =
      '.wsr-upload{max-width:40em;font-size:14px;line-height:1.5}' +
      '.wsr-upload__title{margin:0 0 .5em}' +
      '.wsr-upload__hint{color:#444;margin:0 0 1em}' +
      '.wsr-upload__field{display:block;margin:12px 0}' +
      '.wsr-upload__field span{display:block;font-weight:600;margin-bottom:4px}' +
      '.wsr-upload__base{width:100%;padding:8px;box-sizing:border-box}' +
      '.wsr-upload__check{display:block;margin:12px 0}' +
      '.wsr-upload__btn{padding:10px 20px;font-size:16px;cursor:pointer}' +
      '.wsr-upload__status{margin:12px 0;font-weight:600}' +
      '.wsr-upload-log{margin-top:12px;padding:12px;background:#1a1a1a;color:#e8e8e8;' +
      'font:12px/1.45 monospace;max-height:240px;overflow:auto;border-radius:6px}'
    document.head.appendChild(s)
  }

  function mountUploadPanel(root) {
    injectUploadStyles()
    root.innerHTML =
      '<div class="wsr-upload">' +
      '<h2 class="wsr-upload__title">结构数据上传</h2>' +
      '<p class="wsr-upload__hint">选择游戏或工作台导出的 JSON（单文件不超过 10 MB；过大时最多自动分成 6 个分片页）。小于约 1.9 MB 将整页上传。上传完成后在词条使用 <code>data-wsr-structure="名称"</code> 即可。</p>' +
      '<label class="wsr-upload__field"><span>结构名称</span><input type="text" class="wsr-upload__base" placeholder="例如 PseudoBiosphere" /></label>' +
      '<label class="wsr-upload__field"><span>JSON 文件</span><input type="file" accept=".json,application/json" class="wsr-upload__file" /></label>' +
      '<label class="wsr-upload__check"><input type="checkbox" class="wsr-upload__overwrite" checked /> 覆盖已有同名数据（推荐）</label>' +
      '<button type="button" class="wsr-upload__btn">开始上传</button>' +
      '<p class="wsr-upload__status" aria-live="polite"></p>' +
      '<div class="wsr-upload-log"></div>' +
      '</div>'

    var baseInput = root.querySelector('.wsr-upload__base')
    var fileInput = root.querySelector('.wsr-upload__file')
    var overwriteInput = root.querySelector('.wsr-upload__overwrite')
    var btn = root.querySelector('.wsr-upload__btn')
    var statusEl = root.querySelector('.wsr-upload__status')
    var logEl = root.querySelector('.wsr-upload-log')

    fileInput.addEventListener('change', function () {
      if (fileInput.files && fileInput.files[0] && !baseInput.value.replace(/^\s+|\s+$/g, '')) {
        baseInput.value = basenameFromFile(fileInput.files[0])
      }
    })

    btn.addEventListener('click', function () {
      if (!fileInput.files || !fileInput.files[0]) {
        statusEl.textContent = '请先选择 JSON 文件'
        return
      }
      if (!mw || !mw.Api) {
        statusEl.textContent = '请在已登录的灰机 Wiki 页面中使用，并启用 StructureRenderUpload 小工具'
        return
      }
      btn.disabled = true
      statusEl.textContent = '上传中，请勿关闭页面…'
      runUpload(
        {
          file: fileInput.files[0],
          baseName: baseInput.value,
          overwrite: overwriteInput.checked,
          logEl: logEl,
          onProgress: function (msg) {
            statusEl.textContent = msg
          }
        },
        function () {
          statusEl.textContent = '上传成功'
          btn.disabled = false
        },
        function (err) {
          statusEl.textContent = '失败：' + (err && err.message ? err.message : String(err))
          log(logEl, '错误：' + statusEl.textContent)
          btn.disabled = false
        }
      )
    })
  }

  window.StructureRenderUpload = {
    runUpload: runUpload,
    mountUploadPanel: mountUploadPanel
  }

  $(function () {
    var root = document.getElementById('wsr-structure-upload-root')
    if (root) {
      mountUploadPanel(root)
    }
  })
})()
