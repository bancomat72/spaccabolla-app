'use strict';
/* Spaccabolla — foto nei post come su Telegram: anteprima e ritaglio prima
   della pubblicazione. Il ritaglio avviene nel browser (canvas, nessuna
   libreria esterna): la foto ritagliata sostituisce il file nel modulo,
   il server continua a verificare formato e dimensione (max 5 MB). */
(function () {
  var MAX_BYTES = 5 * 1024 * 1024;
  var MAX_SOURCE_BYTES = 25 * 1024 * 1024;
  var ASPECTS = [
    { id: 'libero', label: 'Libero', ratio: null },
    { id: '1:1', label: '1:1', ratio: 1 },
    { id: '4:5', label: '4:5', ratio: 4 / 5 },
    { id: '16:9', label: '16:9', ratio: 16 / 9 }
  ];
  var originals = new WeakMap(); // input -> File originale (per ri-ritagliare)

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function readAsDataURL(file) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(r.result); };
      r.onerror = reject;
      r.readAsDataURL(file);
    });
  }
  function setInputFile(input, file) {
    try {
      var dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      return true;
    } catch (e) { return false; }
  }

  document.querySelectorAll('input.photo-input[type="file"]').forEach(function (input) {
    var form = input.closest('form');
    var preview = form && form.querySelector('img.photo-preview');
    if (!preview) return;

    // Pulsanti sotto l'anteprima: ritaglia di nuovo / rimuovi
    var tools = el('div', 'photo-tools');
    tools.hidden = true;
    var cropBtn = el('button', 'attach-btn', '✂️ Ritaglia');
    cropBtn.type = 'button';
    var removeBtn = el('button', 'attach-btn', '🗑 Rimuovi foto');
    removeBtn.type = 'button';
    var gifNote = el('span', 'muted', 'GIF: ritaglio non disponibile, viene pubblicata com\u2019è.');
    gifNote.hidden = true;
    tools.append(cropBtn, removeBtn, gifNote);
    preview.after(tools);

    function clearPhoto() {
      input.value = '';
      originals.delete(input);
      preview.hidden = true;
      preview.removeAttribute('src');
      tools.hidden = true;
    }
    function showPreview(file) {
      return readAsDataURL(file).then(function (url) {
        preview.src = url;
        preview.hidden = false;
        tools.hidden = false;
        var isGif = file.type === 'image/gif';
        cropBtn.hidden = isGif;
        gifNote.hidden = !isGif;
      });
    }

    removeBtn.addEventListener('click', clearPhoto);
    cropBtn.addEventListener('click', function () {
      var orig = originals.get(input) || (input.files && input.files[0]);
      if (orig) openCropper(orig, true);
    });

    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      if (!file) { clearPhoto(); return; }
      if (file.size > MAX_SOURCE_BYTES) {
        alert('Foto troppo grande: massimo 25 MB prima del ritaglio.');
        clearPhoto();
        return;
      }
      originals.set(input, file);
      if (file.type === 'image/gif') {
        if (file.size > MAX_BYTES) {
          alert('GIF troppo grande: massimo 5 MB.');
          clearPhoto();
          return;
        }
        showPreview(file);
        return;
      }
      openCropper(file, false);
    });

    /* ---------------- Ritagliatore ---------------- */
    function openCropper(file, isRecrop) {
      loadOrientedImage(file).then(function (loaded) {
        buildCropper(file, loaded, isRecrop);
      }).catch(function () {
        // Se il browser non riesce a leggere la foto, ripiega sull'originale
        if (file.size <= MAX_BYTES) { setInputFile(input, file); showPreview(file); }
        else { alert('Non riesco a leggere questa foto. Provane un\u2019altra.'); if (!isRecrop) clearPhoto(); }
      });
    }

    // Rispetta l'orientamento EXIF delle foto del telefono, se supportato
    function loadOrientedImage(file) {
      function fromDataURL() {
        return readAsDataURL(file).then(function (url) {
          return new Promise(function (resolve, reject) {
            var img = new Image();
            img.onload = function () { resolve({ src: url, width: img.naturalWidth, height: img.naturalHeight }); };
            img.onerror = reject;
            img.src = url;
          });
        });
      }
      if (window.createImageBitmap) {
        return createImageBitmap(file, { imageOrientation: 'from-image' }).then(function (bmp) {
          var c = document.createElement('canvas');
          c.width = bmp.width; c.height = bmp.height;
          c.getContext('2d').drawImage(bmp, 0, 0);
          if (bmp.close) bmp.close();
          return { src: c.toDataURL('image/jpeg', 0.92), width: c.width, height: c.height };
        }).catch(fromDataURL);
      }
      return fromDataURL();
    }

    function buildCropper(file, loaded, isRecrop) {
      var iw = loaded.width, ih = loaded.height;
      if (!iw || !ih) { if (!isRecrop) clearPhoto(); return; }

      var overlay = el('div', 'crop-overlay');
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-label', 'Ritaglia foto');
      var box = el('div', 'crop-box');
      var head = el('div', 'crop-head');
      head.append(el('b', null, '✂️ Ritaglia foto'),
        el('span', 'muted', 'Sposta con un dito, pizzica per zoomare'));
      var stage = el('div', 'crop-stage');
      var frame = el('div', 'crop-frame');
      var img = el('img', 'crop-img');
      img.src = loaded.src;
      img.alt = '';
      img.draggable = false;
      var grid = el('div', 'crop-grid');
      var handle = el('div', 'crop-handle');
      handle.title = 'Trascina per ridimensionare (formato Libero)';
      frame.append(img, grid, handle);
      stage.append(frame);

      var aspectRow = el('div', 'crop-aspects');
      var aspectBtns = ASPECTS.map(function (a) {
        var b = el('button', 'crop-aspect', a.label);
        b.type = 'button';
        b.dataset.aspect = a.id;
        b.addEventListener('click', function () { setAspect(a); });
        aspectRow.append(b);
        return b;
      });

      var zoomRow = el('div', 'crop-zoom');
      var zoom = document.createElement('input');
      zoom.type = 'range'; zoom.min = '1'; zoom.max = '4'; zoom.step = '0.01'; zoom.value = '1';
      zoom.setAttribute('aria-label', 'Zoom foto');
      zoomRow.append(el('span', null, '🔍'), zoom);

      var actions = el('div', 'crop-actions');
      var cancelBtn = el('button', 'btn secondary', 'Annulla'); cancelBtn.type = 'button';
      var originalBtn = el('button', 'btn secondary', 'Usa originale'); originalBtn.type = 'button';
      originalBtn.hidden = file.size > MAX_BYTES;
      var confirmBtn = el('button', 'btn', '✓ Fatto'); confirmBtn.type = 'button';
      actions.append(cancelBtn, originalBtn, confirmBtn);

      box.append(head, stage, actions); // semplice tipo Telegram: niente formati ne' slider
      overlay.append(box);
      document.body.append(overlay);
      document.body.classList.add('crop-open');

      var state = { aspect: ASPECTS[0], fw: 0, fh: 0, zoom: 1, x: 0, y: 0 };

      function stageBox() {
        var w = Math.min(window.innerWidth * 0.92, 560);
        var h = Math.min(window.innerHeight * 0.52, 520);
        return { w: Math.max(240, w), h: Math.max(200, h) };
      }
      function fitFrame(ratio) {
        var s = stageBox();
        var fw = s.w, fh = fw / ratio;
        if (fh > s.h) { fh = s.h; fw = fh * ratio; }
        state.fw = Math.round(fw); state.fh = Math.round(fh);
      }
      function baseScale() { return Math.max(state.fw / iw, state.fh / ih); }
      function layout() {
        var scale = baseScale() * state.zoom;
        var w = iw * scale, h = ih * scale;
        state.x = Math.min(0, Math.max(state.fw - w, state.x));
        state.y = Math.min(0, Math.max(state.fh - h, state.y));
        frame.style.width = state.fw + 'px';
        frame.style.height = state.fh + 'px';
        img.style.width = w + 'px';
        img.style.height = h + 'px';
        img.style.transform = 'translate(' + state.x + 'px,' + state.y + 'px)';
        handle.hidden = true;
        zoom.value = String(state.zoom);
      }
      function center() {
        var scale = baseScale() * state.zoom;
        state.x = (state.fw - iw * scale) / 2;
        state.y = (state.fh - ih * scale) / 2;
      }
      function setAspect(a) {
        state.aspect = a;
        aspectBtns.forEach(function (b) { b.classList.toggle('active', b.dataset.aspect === a.id); });
        fitFrame(a.ratio || (iw / ih));
        state.zoom = 1;
        center();
        layout();
      }
      function setZoom(z, cx, cy) {
        var old = baseScale() * state.zoom;
        state.zoom = Math.min(4, Math.max(1, z));
        var scale = baseScale() * state.zoom;
        if (cx == null) { cx = state.fw / 2; cy = state.fh / 2; }
        // Mantiene fermo il punto sotto le dita/cursore
        state.x = cx - (cx - state.x) * (scale / old);
        state.y = cy - (cy - state.y) * (scale / old);
        layout();
      }

      zoom.addEventListener('input', function () { setZoom(Number(zoom.value)); });
      frame.addEventListener('wheel', function (e) {
        e.preventDefault();
        var r = frame.getBoundingClientRect();
        setZoom(state.zoom * (e.deltaY < 0 ? 1.08 : 0.92), e.clientX - r.left, e.clientY - r.top);
      }, { passive: false });

      // Trascina per spostare; due dita per zoom (pinch)
      var pointers = new Map();
      var lastPinch = null;
      frame.addEventListener('pointerdown', function (e) {
        if (e.target === handle) return;
        frame.setPointerCapture(e.pointerId);
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        lastPinch = null;
      });
      frame.addEventListener('pointermove', function (e) {
        if (!pointers.has(e.pointerId)) return;
        var prev = pointers.get(e.pointerId);
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pointers.size === 1) {
          state.x += e.clientX - prev.x;
          state.y += e.clientY - prev.y;
          layout();
        } else if (pointers.size === 2) {
          var pts = Array.from(pointers.values());
          var dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          var mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
          if (lastPinch) {
            var r = frame.getBoundingClientRect();
            state.x += mid.x - lastPinch.mid.x;
            state.y += mid.y - lastPinch.mid.y;
            setZoom(state.zoom * (dist / lastPinch.dist), mid.x - r.left, mid.y - r.top);
          }
          lastPinch = { dist: dist, mid: mid };
        }
      });
      function endPointer(e) { pointers.delete(e.pointerId); lastPinch = null; }
      frame.addEventListener('pointerup', endPointer);
      frame.addEventListener('pointercancel', endPointer);

      // Formato Libero: trascina l'angolo per ridimensionare il riquadro
      handle.addEventListener('pointerdown', function (e) {
        e.stopPropagation();
        handle.setPointerCapture(e.pointerId);
        var start = { x: e.clientX, y: e.clientY, fw: state.fw, fh: state.fh };
        function move(ev) {
          var s = stageBox();
          state.fw = Math.round(Math.min(s.w, Math.max(120, start.fw + (ev.clientX - start.x))));
          state.fh = Math.round(Math.min(s.h, Math.max(90, start.fh + (ev.clientY - start.y))));
          layout();
        }
        function up() {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', up);
          handle.removeEventListener('pointercancel', up);
        }
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
      });

      function close() {
        overlay.remove();
        document.body.classList.remove('crop-open');
        document.removeEventListener('keydown', onKey);
      }
      function onKey(e) { if (e.key === 'Escape') cancelBtn.click(); }
      document.addEventListener('keydown', onKey);

      cancelBtn.addEventListener('click', function () {
        close();
        if (!isRecrop) clearPhoto(); // annullando la prima scelta, niente foto
      });
      originalBtn.addEventListener('click', function () {
        setInputFile(input, file);
        close();
        showPreview(file);
      });
      confirmBtn.addEventListener('click', function () {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Ritaglio…';
        cropToFile().then(function (cropped) {
          if (!setInputFile(input, cropped)) throw new Error('set-file');
          close();
          return showPreview(cropped);
        }).catch(function () {
          confirmBtn.disabled = false;
          confirmBtn.textContent = '✓ Fatto';
          alert('Ritaglio non riuscito in questo browser. Puoi usare la foto originale.');
          originalBtn.hidden = file.size > MAX_BYTES;
        });
      });

      function cropToFile() {
        var scale = baseScale() * state.zoom;
        var sx = -state.x / scale, sy = -state.y / scale;
        var sw = state.fw / scale, sh = state.fh / scale;
        return new Promise(function (resolve, reject) {
          var src = new Image();
          src.onload = function () {
            var attempts = [
              { max: 1920, q: 0.9 }, { max: 1600, q: 0.82 }, { max: 1280, q: 0.75 }
            ];
            (function attempt(i) {
              var a = attempts[i];
              var k = Math.min(1, a.max / Math.max(sw, sh));
              var c = document.createElement('canvas');
              c.width = Math.max(1, Math.round(sw * k));
              c.height = Math.max(1, Math.round(sh * k));
              var ctx = c.getContext('2d');
              ctx.fillStyle = '#0e1621';
              ctx.fillRect(0, 0, c.width, c.height);
              ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
              c.toBlob(function (blob) {
                if (!blob) return reject(new Error('canvas'));
                if (blob.size > MAX_BYTES && i < attempts.length - 1) return attempt(i + 1);
                if (blob.size > MAX_BYTES) return reject(new Error('too-big'));
                var name = (file.name || 'foto').replace(/\.[^.]+$/, '') + '-ritagliata.jpg';
                resolve(new File([blob], name, { type: 'image/jpeg' }));
              }, 'image/jpeg', a.q);
            })(0);
          };
          src.onerror = reject;
          src.src = loaded.src;
        });
      }

      setAspect(ASPECTS[0]);
    }
  });
})();
